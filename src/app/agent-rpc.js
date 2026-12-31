// A session driven over a runtime protocol instead of a terminal (#568).
//
// Every other backend is a CLI in a PTY: bytes in, bytes out, and the app reads the transcript afterwards.
// A backend that declares `transport` runs its binary as a child process on a PIPE instead — commands in,
// events out — and the app draws the conversation itself. This module owns that pipe for every such
// session, and it is backend-blind: the backend's `rpc` half turns lines into the app's own ops and the
// app's requests into lines (`src/backends/<id>/rpc-protocol.js` for the one that exists).
//
// WHY THE PROCESS IS WRAPPED TO LOOK LIKE A PTY. `src/app/terminal/spawn.js` builds the session object and
// hands it to everything that already knows how to stop, quit, re-key and clean up a session:
// `stop-session` calls `session.pty.kill()`, the quit path (`session-shutdown.js`) reads `session.pty.pid`,
// the exit handler hangs off `onExit`, and the trigger watcher writes into `session.pty`. Giving the child
// the same four members is what lets all of that run unchanged, instead of teaching each of them a second
// kind of session. `resize`, `pause` and `resume` are answered and do nothing — there is no screen.
//
// `write(data)` is kept MEANINGFUL rather than stubbed: text followed by a carriage return is a turn. That
// is what the renderer's seed prompt, the trigger watcher and a launcher all send into a PTY, so each of
// them reaches a runtime-driven session without knowing it is one.
//
// What crosses to the renderer is the backend's neutral ops on one channel, `agent-event`, routed to the
// window that renders the session — the same routing `terminal-data` gets, for the same reason. What this
// module reports about the session's STATE (busy, idle) goes through `hooks.deliverBindSignal`, the path a
// terminal's binding extension takes, so the turn-hold, the attention inbox and the timeline cannot tell
// the two apart.
'use strict';

const { spawn: spawnChild, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { completePaths } = require('./path-completion');
const { createRegistry: createDocumentRegistry } = require('./documents');
const { runShellLine } = require('./agent-shell');
const { openJob } = require('./session-job');
const { measured } = require('../perf');

let ctx = null;

// Where a file the app produced goes when the user named none. Under the app's own data directory, and
// deliberately NOT beside the session: a runtime asked to export itself with no path writes into its
// working directory, which is the user's project — measured, and an untracked file appearing in somebody's
// repository is not an answer to what they asked. A path the user DID name is theirs and is taken as given,
// resolved against the session's own directory the way a shell would.
const EXPORT_DIR_NAME = 'exports';

/**
 * @param {object} context
 * @param {Map} context.activeSessions
 * @param {() => Electron.BrowserWindow|null} context.getMainWindow  a GETTER — see the ctx rule.
 * @param {(id: string) => Electron.BrowserWindow|null} [context.windowForSession]
 * @param {(tag: string, id: string) => object|null} context.adoptSessionId
 * @param {(sessionId: string, hook: object) => void} context.deliverBindSignal
 * @param {() => boolean} context.getAppQuitting
 * @param {string} [context.dataDir]  where a file a session produced goes when nobody named a path
 * @param {Electron.Clipboard} [context.clipboard]  arrives through ctx like every other Electron part,
 *   so this module stays loadable under `node --test`
 * @param {object} [context.approvalMemory]  `app/approval-memory.js`: what the user already allowed (#731)
 * @param {(cwd: string) => string} [context.shellFor]  the shell a terminal of this app opens in that
 *   directory — where a `!` line runs for a runtime that has no shell command of its own (#786)
 * @param {object} context.log
 */
function init(context) {
  ctx = context;
}

// How long a request may wait for its response. `get_messages` on a long session is the slowest thing
// asked, and it is asked when a tab mounts — long enough not to fail a big transcript, short enough that a
// wedged child does not leave a view waiting forever.
const RESPONSE_TIMEOUT_MS = 20000;
const TURN_START_WAIT_MS = 5000; // how long a prompt the runtime took may leave the next one held before its turn begins
const ANSWER_ENDED_WAIT_MS = 10 * 60 * 1000; // how long a maintenance action that ends with its answer may hold prompts

// How long a runtime may take to answer ANYTHING after it was started (#647). A request written before the
// runtime reads its input waits in the pipe and is answered once it does — Pi attaches its reader only after
// its extensions have loaded and `session_start` has run, which includes the resources extension's MCP
// servers (up to their own 5 s cap) and a TypeScript compile per extension. Several sessions starting at
// once — a restore after a restart — stretch that, and measuring the ordinary timeout from the spawn told a
// view mounting into a healthy session that it "did not answer". So until the first response arrives a
// request waits at least until this much time has passed since the start; after that the ordinary timeout
// applies. The child exiting still resolves everything at once, so this is a bound on a runtime that is
// alive and silent, not on one that died.
const STARTUP_TIMEOUT_MS = 120000;

// How often a streamed turn is redrawn at most. Pi sends a delta per token; forwarding every one would
// rebuild the partial message in the renderer a few hundred times a second. The LAST partial always goes
// out, and anything else that happens flushes it first, so nothing is reordered and nothing is dropped.
const PARTIAL_INTERVAL_MS = 60;

// How often the context fill is asked again WHILE a turn runs, for a backend whose runtime answers then
// (`contextDuringTurn`, #697). A turn with several tool calls grows the context with every one, and the
// sidebar reads that growth from the transcript line by line; asked only when the run settles, the session
// line sat at the previous settle — measured 17 % against the sidebar's 52 % in one five-call turn. Each
// finished entry schedules one ask at most this long after it, so a burst of entries costs one request.
const CONTEXT_FOLLOW_MS = 1500;

// The first ask of the fill comes before a runtime's servers have connected, so its answer lacks them (#758, measured:
// 31.5 s and 37 s until the last of one machine's servers settled). A half that declares `serversSettled` is asked about its
// servers at these growing gaps, 62 s in all, and the fill is asked once more when they have settled or the tries
// have run out. A server answer costs little, a fill answer more, which is why this does not simply ask the fill.
const CONTEXT_SETTLE_MS = 2000;
const CONTEXT_SETTLE_MAX_MS = 16000;
const CONTEXT_SETTLE_TRIES = 6;

// How many finished entries are kept for an attach that reads the conversation from the transcript file
// (see `attach`). The file can lag the stream by the entry being written, never by a whole turn, so this
// is a bound on a window of milliseconds rather than a second log of the session.
const RECENT_APPENDS_CAP = 64;
// The spawn path says one or two things at the start (#754); a bound, so a caller that misuses `notice` for a
// stream cannot grow what every attach carries.
const START_NOTICES_CAP = 4;

// How long a turn the runtime owes may take to start after the one before it ended. Measured on Claude Code:
// a queued line's `system/init` follows the previous `result` within tens of milliseconds, so this is a
// bound on a miscount, not a wait anyone sees. It is above the turn-hold's first recheck (4 s), so a hold
// asks at least once while the count still stands.
const OWED_GRACE_MS = 10000;
const STEER_DELIVERED = 'That message has already been delivered.';
const STEER_UNCONFIRMED = 'The session did not confirm that the message was withdrawn, so it may still be delivered.';
const NOT_ANSWERING = 'The session does not answer, so nothing more is sent. End it and resume it; the waiting messages then come back to the input.';
const STEERS_GONE_CAP = 50;  // how many delivered steers are remembered, for a withdrawal that comes too late
// How many messages from the app wait to be played back at once (#941): their prompt lines are marked by their words.
const APP_TURN_TEXTS_CAP = 8;

// The id a session goes by now, from the one it was launched under. Only that one: a later move is a new conversation
// (`/clear`), and its old id is a session of its own that may be reopened.
function currentIdOf(launchId) {
  if (!ctx || !ctx.activeSessions || ctx.activeSessions.has(launchId)) return launchId;
  for (const [id, s] of ctx.activeSessions) if (s && s.pty && s.pty._agent && s.pty._agent.launchId === launchId) return id;
  return launchId;
}

// The session this state belongs to, found by the tag spawn.js minted for it. The TAG, not an id: the id is
// what changes when the session is re-keyed onto the one Pi names, and the tag is what `adoptSessionId` and
// every other re-key already follow.
function findSession(tag) {
  if (!ctx || !ctx.activeSessions) return null;
  for (const [id, s] of ctx.activeSessions) {
    if (s && s._terminalTag === tag) return { id, session: s };
  }
  return null;
}

/**
 * The absolute file a `/export`-shaped request should write to, or null when it cannot be named.
 * `named` is what the user typed after the command; empty means they named nothing.
 *
 * The backend names the FILE (its format is its own — `exportFileName`), the app names the DIRECTORY.
 *
 * The directory is created for BOTH branches, and that is what the runtime is being spared: it is handed
 * a path, and a parent that does not exist comes back as an errno the user reads as a failed export
 * rather than as a missing folder. `/export out/session.html` in a project with no `out/` is the case.
 *
 * A leading `~` is expanded, because it is a path the USER typed and they mean their home directory.
 * Left alone, `path.resolve` would make it a directory called `~` inside the project — which is exactly
 * the outcome the default branch exists to avoid, reached by a shell-shaped path. This is not the
 * CLI-home rule in `.claude/rules/main-process.md`: that one is about composing a backend's store path,
 * and this is one character somebody typed.
 */
function expandHome(p) {
  if (p !== '~' && !/^~[\\/]/.test(p)) return p;
  return path.join(os.homedir(), p.slice(1));
}

function exportTarget(rpc, state, sessionLabel, named) {
  const typed = String(named || '').trim();
  const file = typed
    ? path.resolve(state.cwd || process.cwd(), expandHome(typed))
    : (typeof rpc.exportFileName === 'function' && ctx && ctx.dataDir
      ? path.join(ctx.dataDir, EXPORT_DIR_NAME, rpc.exportFileName(sessionLabel))
      : '');
  if (!file) return null;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { return null; }
  return file;
}

function stateFor(sessionId) {
  const s = ctx && ctx.activeSessions ? ctx.activeSessions.get(sessionId) : null;
  // A terminal on Windows has an `_agent` too: node-pty's own. Only a state of this module names a protocol (#937).
  const agent = s && s.pty && !s.exited ? s.pty._agent : null;
  return agent && agent.rpc ? agent : null;
}

/**
 * A core caller that follows one session without a view (#507 slice 2b, spec 39): the review runner. `observer` is
 * `{ onBusy(busy, outcome), onEntry(entry, text), onPartial(text), onAsk(request) -> answer | null, onExit() }`, every
 * member optional. `onPartial` hands the text of the entry still streaming (coalesced), `null` once it is gone.
 * `outcome` is what the decoder put on an idle edge: `'stopped'` (a Stop ended the turn), `'failed'`, or `null` for a
 * turn that ended on its own. `text` is
 * the backend's `rpc.assistantTextOf(entry)`: the text of an assistant entry, `null` for anything else. `onAsk` is asked
 * BEFORE the approval memory and the card: an answer is written to the runtime and nothing is drawn or reported (an
 * answer that cannot be written falls through to the card). A session without an observer runs exactly as before.
 * Two more members for an observer whose asks go to the user (the task runner, spec 41): `answersFromMemory: false`
 * keeps the approval memory from answering them or remembering an answer (a mode switch then settles none either), and
 * `onAskSettled(id)` says a question left the open set (answered, withdrawn, closed with the run, or, for an observer that
 * keeps the memory, settled by a mode switch).
 * The members are called synchronously in the middle of an op: `onBusy` before the rest of that edge's bookkeeping
 * (the report, the held queue). An observer that calls back into this module defers that work (`setImmediate`).
 * -> true when the session was found.
 */
function observe(sessionId, observer) {
  const state = stateFor(sessionId);
  if (!state) return false;
  state.observer = observer && typeof observer === 'object' ? observer : null;
  return true;
}

// Whether what was allowed before (the mode, the session's keys, the project's rules) may answer this session's asks, and
// whether an answer may be remembered. An observer that says `answersFromMemory: false` (the task runner) turns both off.
function usesApprovalMemory(state) {
  return !(state.observer && state.observer.answersFromMemory === false);
}

// A question left `state.asks`: answered, withdrawn by the runtime, closed with the run, or settled by a mode switch.
function noteAskSettled(state, id) {
  notifyObserver(state, 'onAskSettled', id);
}

// One member of a session's observer. A throw is the observer's problem and never breaks the stream it watches.
function notifyObserver(state, member, ...args) {
  const fn = state.observer && state.observer[member];
  if (typeof fn !== 'function') return undefined;
  try { return fn(...args); } catch (err) {
    if (ctx && ctx.log) ctx.log.warn(`[agent-rpc] observer ${member} failed: ${err.message}`);
    return undefined;
  }
}

// Every op carries a sequence number. A view that mounts mid-turn asks for the conversation so far, and the
// runtime's answer is a snapshot taken at one moment while ops keep flowing — the ones already in the
// snapshot must not be applied a second time, and the ones after it must not be lost under the reset. The
// view keeps what arrives while it waits and replays only what is newer than the snapshot's number.
function sendOp(state, op) {
  state.seq += 1;
  const found = findSession(state.tag);
  if (!found) return;
  const w = ctx.windowForSession ? ctx.windowForSession(found.id) : ctx.getMainWindow();
  if (w && !w.isDestroyed()) w.webContents.send('agent-event', found.id, { ...op, seq: state.seq });
}

// How many shells and agents a session runs in the background (#691), for the sidebar. Always to the MAIN
// window: the sidebar lives there whichever window renders the session (main-process-windows.md, the routing table).
function announceBackground(state) {
  const found = findSession(state.tag);
  const w = ctx.getMainWindow ? ctx.getMainWindow() : null;
  if (!found || !w || w.isDestroyed()) return;
  const counts = { shells: 0, agents: 0, other: 0 };
  for (const t of state.tasks) {
    if (t && t.kind === 'shell') counts.shells++;
    else if (t && t.kind === 'agent') counts.agents++;
    else counts.other++;
  }
  w.webContents.send('agent-background', found.id, counts);
}

/**
 * The `rpc` this session runs with. A half that keeps no state per session is that object as declared. A half that
 * does (#734: a runtime whose turns and requests carry ids the protocol hands out, so a stop has to name the turn that
 * runs) declares `createInstance(spawn)`, and what it answers is laid over the half: its own members win, every other
 * key still reads the half's. `spawn` is `{ cwd, env, options, appliedOptions, forkFrom, init, link }` — `init` is what
 * the backend's `buildLaunch` put on the launch for it, handed over untouched (the core never reads it), and `link` is
 * `{ write, request }`, the core's own, which answers "not running" until the session runs.
 *
 * The answer is a PLAIN object whose own members are copied once: a class instance would keep its methods on its
 * prototype, where the copy does not reach, and the half's stateless members would run in their place without a word —
 * so anything else is refused, as is an answer that is no object at all. A getter is read once at that copy; state
 * lives in what the members close over. Capability keys the view is told about from the declared half (`imageInput`,
 * `shellLines`, …) stay the half's: an instance that answered them differently would disagree with the view. A refusal
 * throws, so spawn.js's catch releases what it allocated, as for a child that did not start.
 */
function instanceOf(rpc, spawn) {
  if (!rpc || typeof rpc.createInstance !== 'function') return rpc;
  const instance = rpc.createInstance(spawn);
  const proto = instance && typeof instance === 'object' ? Object.getPrototypeOf(instance) : undefined;
  if (proto !== Object.prototype && proto !== null) throw new Error('the backend could not set up its protocol for this session');
  return Object.assign(Object.create(rpc), instance);
}

/**
 * Start one runtime-driven session.
 *
 * `rpc` is the backend's protocol half (its descriptor's `rpc`), `command`/`args` are the resolved launch,
 * `tag` is the terminal tag spawn.js minted, `forkFrom` the session a fork was started from (handed to the
 * backend's transcript read, see `attachFromTranscript`). Answers the PTY-shaped process spawn.js stores as
 * `session.pty`. Throws if the child cannot be started, so spawn.js's own catch releases what it allocated.
 */
function start({ tag, rpc: declared, command, args, cwd, env, label, timeouts, forkFrom, forkAt, options, appliedOptions, backendId, init: launchInit, mcpLaunchRows = null, sharedDescendants = false, isSharedHelper = null }) {
  if (!ctx) throw new Error('agent-rpc is not initialised');
  // The link is the instance's way back into this session (#734): the same `write` and `request` the core uses. Both are
  // declared further down and read `state`, so until the session runs (`linked`, set once `state` exists) the link
  // answers as for a stopped session — a call while the instance is built, or from a timer it set when the spawn then
  // failed, gets "not running" instead of throwing on the main process. Its request does not wait for the bootstrap,
  // because the bootstrap is made of them.
  let linked = false;
  const link = {
    write: (obj) => (linked ? write(obj) : false),
    request: (build, opts) => (linked ? requestNow(build, opts) : Promise.resolve({ success: false, error: 'not running' })),
  };
  const rpc = instanceOf(declared, { cwd, env, options, appliedOptions, forkFrom, init: launchInit, link });
  if (!rpc || typeof rpc.createDecoder !== 'function' || typeof rpc.responseOf !== 'function') {
    throw new Error('this backend declares no protocol');
  }

  const child = spawnChild(command, args || [], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // Its own process group off Windows, so a stop can take Pi's tool children with it (see `kill`).
    detached: process.platform !== 'win32',
  });
  // Attached BEFORE anything can throw: a spawn that fails asynchronously (a directory deleted under it)
  // reports through 'error', and one with no listener goes to the process's uncaught-exception handler.
  if (child) child.on('error', (err) => { if (ctx && ctx.log) ctx.log.warn(`[agent-rpc] child error: ${err.code || err.message}`); });
  if (!child || !child.pid) {
    // A spawn that found nothing reports it through 'error' rather than throwing. Make it throw here, where
    // the caller can still release what it allocated for this session.
    try { child && child.kill(); } catch { /* nothing to stop */ }
    throw new Error(`${label || 'The agent'} could not be started.`);
  }

  // What the runtime starts ends with it (#986). At once, before it can have started anything.
  const job = sharedDescendants ? null : openJob(child.pid, { log: ctx.log, isSharedHelper });

  const exitHandlers = [];
  const state = {
    tag,
    rpc,
    child,
    label: label || 'The agent',
    cwd,                     // the session's project: what an `@` in its input completes against
    forkFrom: forkFrom || null, // the session this one was forked from, for a transcript read before its first turn
    forkAt: forkAt || null,     // the last message such a fork keeps, when it ends before the parent's end (#924)
    // The session's directory goes to the decoder: a runtime may name a file relative to it (#755, Pi's `read`).
    decoder: rpc.createDecoder({ cwd }),
    pending: new Map(),      // request id -> { resolve, timer }
    asks: new Map(),         // request id -> the ask the renderer has not answered yet
    // Shell lines this process started that have not reported back: id -> the command text. The TEXT is
    // kept because every op forwarded for that line carries it — a view that mounts mid-command has
    // never seen the op that named it, and would otherwise draw output under an empty heading.
    localCommands: new Map(),
    localOps: new Map(),     // id -> the newest running op not sent yet (coalesced, like the partial)
    localTimer: null,
    composerLines: new Set(), // shell lines the composer sent that the runtime has not raised yet
    // A runtime with no shell command of its own (#786): the lines this process runs itself, id -> `stop`, and
    // the finished ones still to go to the model (`carryFor`, `deliverShellCarry`).
    shellRuns: new Map(),
    shellCarry: [],
    env,
    liveSubagents: new Map(), // agentId -> the session id its start went out under, until its end (#769); closed on exit
    navigations: new Set(),  // moves in the branch tree this process asked for and has not heard back on
    queue: { steering: [], followUp: [] },
    busy: false,
    // A prompt written to a runtime that acknowledges its turns, whose turn has not begun: it refuses a second one in
    // that gap (measured, spec 45). The next busy edge or an answer saying no turn follows clears it.
    turnInFlight: false,
    turnStartTimer: null,    // how long `turnInFlight` may wait for its turn — see `settleTurnGap`
    maintenance: null,      // the running idle-maintenance action, { action, endsBy, confirmedBy, confirmed } — see `maintain`
    // A live MCP reload is in flight (spec 50): a turn written now would meet a runtime that is restarting servers, so prompts
    // are held like during maintenance and go out when the answer is in (`reloadMcp`). Generic: every backend that reloads.
    reloading: false,
    mcpLaunchRows: Array.isArray(mcpLaunchRows) ? mcpLaunchRows : null, // the project's rows the launch gave the backend, never logged
    typed: '',               // what `write()` has collected towards the next carriage return
    partialTimer: null,
    partialOp: null,
    stderrTail: '',
    exited: false,
    seq: 0,                  // the number of the last op sent — see sendOp
    startedAt: Date.now(),
    answered: false,         // has the runtime answered any request yet — see STARTUP_TIMEOUT_MS
    ranToBound: false,       // a request that waited for that bound ran out — see `startBootstrap` (#980)
    // The last finished entries sent, for an attach from the transcript file — kept only when the backend
    // can name an entry (`entryKey`), because a merge without a key could only guess what is a repeat.
    recentAppends: [],
    resets: 0,               // how many times the conversation was replaced — see `attachFromTranscript`
    owed: 0,                 // turn lines written while busy that have not started yet — see `turnQueueOf`
    owedTimer: null,
    turnStartedAt: 0,        // when the last turn began, for the turn-hold's "did the queued one start"
    stopping: false,         // a graceful stop is waiting for the child — see `kill`
    tasks: [],               // what runs in the background, as the backend last listed it (#691)
    taskFiles: new Map(),    // task id -> the output file a notice named, kept once it held output (#725)
    documents: createDocumentRegistry(), // the document paths this session's backend reported — what `document-open` accepts (#755)
    suggestion: null,        // the next prompt the runtime proposed after the last turn (#693)
    context: null,           // the context fill and the model, as the backend last read them (#691)
    contextAt: 0,            // when that fill was read...
    contextStale: false,     // ...and whether a compaction took place since (#963)
    compactedAt: 0,          // when the last one was seen
    userTurns: 0,            // how many prompts the user sent from the composer (#963)
    stops: 0,                // and how many times they pressed Stop
    startNotices: [],        // what the spawn path said through `notice`, handed to an attach until a turn runs (#754)
    stateModel: null,        // the model the runtime's state names, where the fill's answer names none (#692)
    modelValue: null,        // the model the view chose in this session (#865), by the value its backend listed it under...
    modelValueKey: '',       // ...and the model the fill named right after, which says whether the choice still stands
    modelListing: null,      // the last listing, a few seconds (#865)
    mode: null,              // the permission mode the runtime last named, in the backend's words (#696)
    contextTimer: null,      // an ask of the fill scheduled during a turn (#697)
    contextSettleTimer: null, // the next look at the servers, for the fill they add (#758)
    contextAsked: 0,         // the number of the last ask of the fill sent, and of the last one applied —
    contextApplied: 0,       //   an answer older than one already drawn is dropped
    // Prompts sent while a turn runs, held here rather than written to the runtime (#702), so each can still be
    // withdrawn or taken back for editing: `{ id, text, images, at }`, oldest first. `heldPaused` is set by a
    // Stop, after which they wait for the user instead of starting the next turn by themselves.
    held: [],
    heldPaused: false,
    heldInFlight: false,     // a held prompt was written and its turn has not started yet — see flushHeld
    // Steers the runtime took and has not delivered yet (#995), `{ id, text, images, skill, at }`, oldest first — only for
    // a half that can take one back. `as` is the text the runtime's queue holds it under, null while it holds none.
    steers: [],
    steersGone: [],          // the ids of the last delivered ones
    steersMoving: false,     // the runtime's queue was cleared for a withdrawal and the others are not back yet
    steersStuck: false,      // ...and the clear has had no answer in the time a request may take
    // Turns the APP sends this session (#941: a review or task it started has ended), `{ text, by }`, oldest first. They go out
    // through `deliverAppTurn`, after everything of the user's; `appTurnTexts` are the ones written whose prompt has not
    // been played back yet, so that line is marked as the app's when it is (`appTurn: true`). `by: 'agent'` is a prompt the
    // session's own agent wrote for after its compaction (#963), marked `appTurnBy: 'agent'` beside it.
    appTurns: [],
    appTurnTexts: [],
    appTurnInFlight: false,  // an app turn was written and its turn has not started yet, as `heldInFlight`
    // A Stop holds the app's messages until the user sends something again (#702, owner decision E1). Their own flag, not
    // `heldPaused`: that one is dropped at the Stop's idle edge when no prompt of the user's is held.
    appTurnsPaused: false,
    appWaitTold: 'null',     // what the view was last told of the waiting messages (#944), as JSON
    // What a backend offers per launch (`modesOffered`) is read from the options the spawn-applied hooks got.
    appliedOptions: appliedOptions || options || {},
    backendId: backendId || null, // whose approvals are remembered (#731)
    boot: null,              // the half's handshake while it runs, a Promise of whether it succeeded — see `startBootstrap`
    launchId: null,          // what this session was called until the runtime named it, see `currentIdOf`
    bootError: null,         // the sentence a failed handshake ended this session with
    identitySettled: false,  // has the runtime named its session once — see `adoptIdentity`
    observer: null,          // a core caller following this session without a view — see `observe` (spec 39)
  };
  // The tests shorten these; the app never passes them.
  const responseMs = (timeouts && timeouts.responseMs) || RESPONSE_TIMEOUT_MS;
  const startupMs = (timeouts && timeouts.startupMs) || STARTUP_TIMEOUT_MS;
  const contextFollowMs = (timeouts && timeouts.contextFollowMs) || CONTEXT_FOLLOW_MS;
  const contextSettleMs = (timeouts && timeouts.contextSettleMs) || CONTEXT_SETTLE_MS;

  // Both streamed things at once: the assistant turn being written, and any shell line writing beside it.
  // They are separate streams and can run together, but they share ONE order in the view, so whatever
  // needs ordering flushes both — a notice drawn between two halves of a command's output would read as
  // part of it.
  function flushPartial() {
    if (state.partialTimer) { clearTimeout(state.partialTimer); state.partialTimer = null; }
    if (state.partialOp) {
      const op = state.partialOp;
      state.partialOp = null;
      sendOp(state, op);
      // The text streaming now, for a core observer (spec 39): what a review has written so far when it is cut off.
      // Coalesced like the view's copy; `null` once the entry is finished or the partial cleared.
      if (state.observer) {
        let text = null;
        try { text = op.entry && typeof rpc.assistantTextOf === 'function' ? rpc.assistantTextOf(op.entry) : null; } catch { text = null; }
        notifyObserver(state, 'onPartial', typeof text === 'string' ? text : null);
      }
    }
    flushLocalOps();
  }

  function flushLocalOps(only) {
    if (only !== undefined) {
      const op = state.localOps.get(only);
      state.localOps.delete(only);
      if (op) sendOp(state, op);
      if (!state.localOps.size && state.localTimer) { clearTimeout(state.localTimer); state.localTimer = null; }
      return;
    }
    if (state.localTimer) { clearTimeout(state.localTimer); state.localTimer = null; }
    if (!state.localOps.size) return;
    const ops = [...state.localOps.values()];
    state.localOps.clear();
    for (const op of ops) sendOp(state, op);
  }

  // Nothing is written once a stop has closed stdin: the stream is not destroyed yet, so a write would be
  // accepted and then fail asynchronously, and a turn or an answer would report success about nothing.
  //
  // A decoder that declares `noteSent(line)` hears every line that went out, in its own format. Some of what
  // a runtime answers only means something against what it was asked — Claude ends a turn it was told to
  // stop with the same error it gives a failed one — and the decoder is the only place that reads the answer.
  function write(obj) {
    if (state.exited || state.stopping || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
    try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch { return false; }
    if (typeof state.decoder.noteSent === 'function') {
      try { state.decoder.noteSent(obj); } catch (err) { ctx.log.warn(`[agent-rpc] decoder did not take a sent line: ${err.message}`); }
    }
    return true;
  }

  // One request, one response. The runtime answers under the `id` it was given — where it spells that id is
  // the backend's `responseOf` — and a request whose response never comes is answered with a refusal after
  // RESPONSE_TIMEOUT_MS so nobody awaits it forever.
  //
  // Two options, each for one caller and each the opposite of a default:
  //
  //   `id`         the runtime echoes it on events of its OWN before the response lands — a shell line's
  //                output arrives under it — so the caller has to know the id in advance.
  //   `timeoutMs`  0 means no timer at all, and the only caller that asks for it is a shell line the
  //                USER started: `!npm test` runs for minutes, and a timeout would report a failure
  //                about a command that is working. Nothing is leaked by it — the child exiting resolves
  //                every pending request (see the exit handler), which is the real bound here.
  //
  // A request sent before the runtime has answered anything waits out its start as well (#647), and one that
  // still finds it silent then resolves as `not started` rather than `no answer`: a runtime that never
  // began reading is a different failure from one that stopped answering, and the view says which.
  //
  // While the half's handshake runs (`startBootstrap`) a request waits for it, and its line is built and its timeout
  // starts only then: what it names (a thread, a turn) may be what the handshake learns.
  function request(build, opts) {
    if (!state.boot) return requestNow(build, opts);
    return state.boot.then(ok => (ok ? requestNow(build, opts) : { success: false, error: 'not running' }));
  }
  function requestNow(build, { id: fixedId, timeoutMs = responseMs } = {}) {
    const id = fixedId || crypto.randomUUID();
    return new Promise((resolve) => {
      const waitsOutStart = timeoutMs > 0 && !state.answered;
      const wait = waitsOutStart
        ? Math.max(timeoutMs, startupMs - (Date.now() - state.startedAt))
        : timeoutMs;
      const timer = wait > 0 ? setTimeout(() => {
        state.pending.delete(id);
        if (waitsOutStart) state.ranToBound = true;
        resolve({ success: false, error: state.answered ? 'no answer' : 'not started' });
      }, wait) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      state.pending.set(id, { resolve, timer });
      if (!write(build(id))) {
        clearTimeout(timer);
        state.pending.delete(id);
        resolve({ success: false, error: 'not running' });
      }
    });
  }
  state.request = request;
  state.write = write;
  state.link = link;
  linked = true;

  // A command the backend says the app answers itself (`appCommandOp`, #719): drawn as the user's line and
  // handled as the op the backend named, with nothing written to the runtime — so it is no turn, raises no
  // busy edge and is never held behind one.
  // A shell line (#786) is not drawn as the user's line: its own entry names the command, as pi-native's does.
  state.answerInApp = (text, op) => {
    if (op.op !== 'shell') {
      sendOp(state, { op: 'append', entry: { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: text.trim() }, prompt: true } });
    }
    handleOp(op);
  };

  // The row is keyed on the session the runtime is on, and the runtime can move (a fork or a new session
  // from inside it). The re-key itself is the one every other backend's live binding goes through.
  function adoptIdentity(id) {
    if (!id || typeof ctx.adoptSessionId !== 'function') return;
    try {
      const moved = ctx.adoptSessionId(tag, String(id));
      if (moved && moved.from && moved.to) {
        if (!state.identitySettled && !state.launchId) state.launchId = moved.from;
        ctx.log.info(`[agent-rpc] session ${moved.from} → ${moved.to} (the runtime named it)`);
        clearTurnGap();
        if (state.maintenance) endMaintenance('rekey');
        if (state.identitySettled) maintenanceEdge('rekey');
        if (state.identitySettled) steersLeftBehind();
        // The first id the runtime names is the conversation the app launched, so what the user allowed for it
        // moves along (#731). A later move is a new conversation or a fork, and starts empty.
        if (!state.identitySettled && ctx.approvalMemory && state.backendId) {
          ctx.approvalMemory.carrySession(state.backendId, moved.from, moved.to);
        }
        // The sidebar's background count under the new id too (#691): the main window re-keys its own copy,
        // and this says it again for a window that missed the move.
        if (state.tasks.length) announceBackground(state);
      }
    } catch (err) {
      ctx.log.warn(`[agent-rpc] could not follow the runtime's session id: ${err.message}`);
    }
    state.identitySettled = true;
  }

  // Two ways a runtime says which session it is on, and a backend declares one or both. A runtime that can
  // be ASKED (`stateCommand` + `sessionIdFromState`) is asked at start and after every settled run; one
  // that ANNOUNCES a move emits an `identity` op when it happens. Asking a runtime that has no such request
  // would build nothing and reject inside the Promise, so a backend without the pair is simply not asked.
  async function followIdentity() {
    if (typeof rpc.stateCommand !== 'function' || typeof rpc.sessionIdFromState !== 'function') return;
    const res = await request(rpc.stateCommand);
    adoptIdentity(res && res.success !== false ? rpc.sessionIdFromState(res) : null);
    noteStateModel(res);
  }
  state.followIdentity = followIdentity;

  // The model, for a runtime whose fill answer does not name it but whose state does (`modelFromState`, #692): the
  // state is asked anyway, so its model goes into the line's context, and a change of it (a model switched inside
  // the session) is drawn with the next ask.
  function noteStateModel(res) {
    if (typeof rpc.modelFromState !== 'function' || !res || res.success === false) return;
    let model = null;
    try { model = rpc.modelFromState(res); } catch { model = null; }
    if (!model || model === state.stateModel) return;
    state.stateModel = model;
    if (state.context && state.context.model === model) return;
    state.context = { ...(state.context || {}), model };
    // Before the session is registered no view can hear it and a numbered op would leave a gap; the attach
    // carries `state.context` instead.
    if (findSession(tag)) sendOp(state, { op: 'context', context: state.context });
  }

  // A context the session is in now, whoever said so: an answer asked for (`followContext`), a `context` op, or the handshake.
  function drawContext(context) {
    // The health badge reads the window this fill reports (`liveWindowOf`, #865): the sidebar is redrawn when the model or
    // the window CHANGED (the first fill, a `/model` typed in the composer, a pick), never per fill.
    const moved = !state.context || state.context.window !== context.window || state.context.compactAtTokens !== context.compactAtTokens || fillKey(state.context) !== fillKey(context);
    state.context = context;
    state.contextAt = Date.now();
    state.contextStale = false;
    sendOp(state, { op: 'context', context });
    if (moved) notifyWindowMoved();
  }

  // The context fill and the model (#691), asked where the backend can be asked (`contextCommand` +
  // `contextFromResponse`), at the start and after every settled run — and, where the half declares
  // `contextDuringTurn`, during a turn as well (`followContextSoon`, #697).
  // Not awaited for the line: an answer that never comes leaves it as it was. The start mode awaits the first one
  // (`followStartMode`), so it answers the context it read, or null.
  async function followContext() {
    if (typeof rpc.contextCommand !== 'function' || typeof rpc.contextFromResponse !== 'function') return null;
    const asked = ++state.contextAsked;
    const res = await request(rpc.contextCommand);
    let context = null;
    try { context = res && res.success !== false ? rpc.contextFromResponse(res) : null; } catch { context = null; }
    // No fill, but the figures beside it (`usageFromResponse`, #921): they go into the context there is, whose fill stays as it was.
    if (!context && res && asked >= state.contextApplied && typeof rpc.usageFromResponse === 'function') {
      let usage = null;
      try { usage = rpc.usageFromResponse(res); } catch { usage = null; }
      if (usage) {
        state.contextApplied = asked;
        state.context = { ...(state.context || (state.stateModel ? { model: state.stateModel } : {})), usage };
        sendOp(state, { op: 'context', context: state.context });
      }
      return null;
    }
    if (!context || asked < state.contextApplied) return context;
    if (!context.model && state.stateModel) context = { ...context, model: state.stateModel };
    state.contextApplied = asked;
    drawContext(context);
    return context;
  }
  state.followContext = followContext;

  // The mode a session starts in, before the runtime names one (#730). A runtime may name its mode only with its
  // first turn, and until then the line showed none. The backend answers from what it knows: the mode its launch
  // set (`launchMode(options, appliedOptions)`: the options `buildLaunch` was handed, and those the spawn-applied
  // hooks were), else one it can ask for (`configuredModeCommand` + `configuredModeFromResponse`), each answering a
  // mode id or null. A backend whose start mode depends on the model (`startModeFor(id, context)`, #753) is asked
  // with the first context answer, `contextAsked`. Whatever the runtime itself names wins: an answer that arrives
  // after a `mode` op is dropped.
  async function followStartMode(contextAsked) {
    if (typeof rpc.modeInfo !== 'function') return;
    let id = null;
    try { id = typeof rpc.launchMode === 'function' ? rpc.launchMode(options || {}, state.appliedOptions) : null; } catch { id = null; }
    if (!id && typeof rpc.configuredModeCommand === 'function' && typeof rpc.configuredModeFromResponse === 'function') {
      const res = await request(rpc.configuredModeCommand);
      try { id = res && res.success !== false ? rpc.configuredModeFromResponse(res) : null; } catch { id = null; }
    }
    if (id && typeof rpc.startModeFor === 'function') {
      // Asked with what is known now first, so a mode that needs no model is drawn at once; only one the backend
      // cannot settle without the model waits for the context.
      const settle = (context) => { try { return rpc.startModeFor(id, context); } catch { return null; } };
      id = settle(state.context) || settle((await contextAsked) || state.context);
    }
    if (!id || state.mode || state.exited) return;
    const mode = rpc.modeInfo(id);
    if (!mode) return;
    state.mode = mode;
    // A mode known at once is known before the session is registered, when no view can hear an op and a
    // numbered op would only leave a gap in the sequence; the attach carries `state.mode` instead.
    if (findSession(tag)) sendOp(state, { op: 'mode', mode });
  }

  // One more ask of the fill once the servers have settled (#758). A turn does not end the wait: one that ran before
  // the servers connected asked too early as well. While a turn runs the look waits, and if the servers settle during
  // one, the ask that turn makes when it settles already has them, so nothing more is asked. `serversSettled` answers
  // true, false while one is still connecting, or null when there is nothing to wait for (or no answer), which ends
  // this without an ask. The tries run out after about a minute, and then the fill is asked anyway.
  function followContextSettled(delay, triesLeft) {
    state.contextSettleTimer = setTimeout(async () => {
      state.contextSettleTimer = null;
      if (state.exited) return;
      if (state.busy) { followContextSettled(delay, triesLeft); return; }
      const res = await request(rpc.serversCommand);
      if (state.exited) return;
      // An answer that arrives while a turn runs is not read: that turn asks the fill itself when it settles.
      if (state.busy) { followContextSettled(delay, triesLeft); return; }
      let settled = null;
      try { settled = rpc.serversSettled(res); } catch { settled = null; }
      if (settled === null) return;
      if (settled === true || triesLeft <= 1) { if (!state.busy) followContext(); return; }
      followContextSettled(Math.min(delay * 2, CONTEXT_SETTLE_MAX_MS), triesLeft - 1);
    }, delay);
    if (typeof state.contextSettleTimer.unref === 'function') state.contextSettleTimer.unref();
  }

  // One ask of the fill, CONTEXT_FOLLOW_MS after the entry that scheduled it, while a turn runs. Only for a
  // runtime measured to answer mid-turn: one that queues the request behind the turn would answer it at the
  // settle anyway, and one that never answers would hold a pending request per entry for the full timeout.
  function followContextSoon() {
    if (rpc.contextDuringTurn !== true || state.contextTimer || state.exited) return;
    state.contextTimer = setTimeout(() => {
      state.contextTimer = null;
      if (state.busy && !state.exited) followContext();
    }, contextFollowMs);
    if (typeof state.contextTimer.unref === 'function') state.contextTimer.unref();
  }

  // A SHELL LINE RUNS ONLY IF THIS WINDOW'S COMPOSER SENT IT.
  //
  // The runtime raises its shell-line marker for every turn that reaches the session, and a turn does not
  // only come from somebody typing: the trigger watcher, a seed prompt and a custom launcher all write
  // into a session through `write()` below. A `!` line arriving that way would run a command with nothing
  // asked — and the decision not to put a typed `!` line through the approval gate was taken about a
  // person at a keyboard, not about a file dropped in a directory.
  //
  // So the composer says what it sent, and a marker is honoured only against that. It fails CLOSED on
  // purpose: a line wrongly taken for injected does not run, which is an annoyance, while one wrongly
  // taken for typed runs a command nobody asked for. Matching the TEXT rather than trusting an order
  // keeps that true when a typed line and an injected one overlap.
  //
  // The reader must spell the command exactly as the backend's marker does, which is why both sides trim
  // the line and then trim what follows the `!`.
  const SHELL_LINE = /^\s*!\s*(?!\s*!)(.+)$/s;
  function shellLineOf(text) {
    const m = SHELL_LINE.exec(String(text == null ? '' : text));
    const command = m ? m[1].trim() : '';
    return command || null;
  }
  function noteComposerLine(text) {
    const command = shellLineOf(text);
    if (!command) return;
    // A bound, not a cache: these are consumed within a second of being sent, and one left behind means
    // the runtime never raised the marker for it.
    if (state.composerLines.size > 16) state.composerLines.clear();
    state.composerLines.add(command);
  }
  state.noteComposerLine = noteComposerLine;

  // A SHELL LINE THIS PROCESS RUNS ITSELF (#786), for a runtime whose protocol has no shell command — Claude
  // Code's stream-json has none, its `!` belongs to the terminal interface. The line runs in the shell a
  // terminal of this app would open in the session's directory, with the session's environment, and is drawn
  // through the same `localCommand` ops a runtime's line gets. What the runtime would have booked into its
  // context is kept instead (`shellCarry`) and goes to the model in the backend's format (`sendCommand`'s
  // `shellLines`): with the next prompt when the user writes first, else as a turn of its own once the line has
  // finished and the session is idle (`deliverShellCarry`, #788) — so the model learns that the command ran even
  // when nobody writes after it. The backend words the ending (`shellLineResult`), as Pi's `shellResult` does
  // for a runtime's line.
  const SHELL_CARRY_CAP = 8;
  function runInApp(id, command) {
    let shellPath = '';
    try { shellPath = ctx.shellFor ? ctx.shellFor(state.cwd) : ''; } catch { shellPath = ''; }
    if (!shellPath) shellPath = process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
    const run = runShellLine({
      command,
      cwd: state.cwd,
      shellPath,
      env: state.env,
      log: ctx.log,
      // Through the coalescing every runtime line's output takes, so a chatty command costs a redraw per
      // interval, not per write.
      onOutput: (output) => handleOp({ op: 'localCommand', id, status: 'running', output }),
    });
    state.shellRuns.set(id, run);
    // A line still running when the conversation is replaced (`/clear`) is not the new one's context.
    const resetsAtStart = state.resets;
    run.done.then((raw) => {
      state.shellRuns.delete(id);
      state.localCommands.delete(id);
      state.localOps.delete(id);
      const line = { command, ...raw };
      const result = rpc.shellLineResult(line);
      sendOp(state, { op: 'localCommand', id, command, status: result.status, output: result.output, exitCode: Number.isInteger(raw.exitCode) ? raw.exitCode : null });
      if (state.exited || state.resets !== resetsAtStart) return;
      state.shellCarry.push(line);
      if (state.shellCarry.length > SHELL_CARRY_CAP) state.shellCarry.shift();
      deliverShellCarry();
    }).catch((err) => {
      state.shellRuns.delete(id);
      state.localCommands.delete(id);
      state.localOps.delete(id);
      ctx.log.warn(`[agent-rpc] a shell line did not finish: ${err.message}`);
    });
  }

  // The finished lines a turn about to be written carries, or null. A line the backend says cannot carry them
  // (`carriesShellLines` — Claude's `/` command, which its CLI would no longer read as a command) leaves them for
  // the next one. Taken off only once the write went through (`send`).
  //
  // A steer and a turn with no text carry none either: a decoder that draws a carrying turn itself (claude-native,
  // whose CLI does not play it back) knows a turn by its text, and a steer it does not track at all.
  function carryFor(text, mode) {
    if (!state.shellCarry.length || mode === 'steer' || !String(text || '').trim()) return null;
    if (typeof rpc.carriesShellLines === 'function' && !rpc.carriesShellLines(text)) return null;
    return state.shellCarry.slice();
  }

  // A finished line goes to the model on its own when no prompt takes it (#788): written as a turn that carries
  // nothing but the lines, as soon as the session is idle — at once, or at the idle edge of the turn that ran
  // meanwhile. It waits on what holds a held prompt back (`flushHeld`): a question open, a held prompt on its
  // way, a turn still owed, a queue a Stop paused. A held prompt that goes out first carries the lines itself.
  //
  // A line the user stopped goes too (owner decision): the model is told it was cancelled and what it had printed
  // by then, so it never goes on from a state the user already changed.
  //
  // It has no in-flight guard of its own, unlike `flushHeld`: only a runtime that answers no turn line runs a line
  // here today (claude-native), and for such a runtime the write itself turns the session busy, so nothing can be
  // written between this turn and its start. A runtime that acknowledges its turns and declares `shellLineResult`
  // would need one.
  function deliverShellCarry() {
    // Every place that delivers a carry is a moment the session may have become free, so an app turn is tried there too.
    if (!state.shellCarry.length) { deliverAppTurn(); return; }
    if (state.exited || state.busy || state.heldPaused || state.heldInFlight || state.asks.size || state.held.length || state.steersMoving) return;
    if (state.turnInFlight || state.maintenance || state.reloading || state.restoring || state.bootError) return;
    if (rpc.sendAcknowledged === false && state.owed > 0) return;
    send({ text: '', mode: 'prompt', carryOnly: true }).then((res) => {
      if (state.exited || (res && res.success !== false)) return;
      if (res && (res.error === 'not started' || res.error === 'no answer')) return;
      ctx.log.info(`[agent-rpc] a shell line's output was not taken (${(res && res.error) || 'refused'}); it waits for the next prompt or idle edge`);
    });
  }
  state.deliverShellCarry = deliverShellCarry;

  // A turn the APP sends (#941), one at a time, when the session is free: idle, nothing of the user's waiting (a held
  // prompt, a shell carry, a question), no turn owed or starting, no maintenance, and not paused by a Stop — the user
  // stopped to look, so nothing starts by itself (#702, owner decision). Its prompt is marked as the app's when it plays
  // back (`appTurnTexts`); the reply is the session's own and is drawn as usual. A refusal puts it back and waits for the
  // next idle edge.
  function deliverAppTurn() {
    writeAppTurn();
    tellAppWait();
  }
  function writeAppTurn() {
    if (!state.appTurns.length || state.appTurnInFlight || state.appTurnsPaused || state.shellCarry.length) return;
    // Not over something the user is typing: the next Send would only be held behind it (as idle maintenance waits too).
    if (state.draft) return;
    if (state.exited || state.stopping || state.busy || state.heldPaused || state.heldInFlight || state.asks.size || state.held.length || state.steersMoving) return;
    if (state.turnInFlight || state.maintenance || state.reloading || state.restoring || state.bootError) return;
    if (rpc.sendAcknowledged === false && state.owed > 0) return;
    // One its sender no longer wants (the agent fetched the result meanwhile) is dropped unsent.
    while (state.appTurns.length && !stillWanted(state.appTurns[0])) state.appTurns.shift();
    if (!state.appTurns.length) return;
    const item = state.appTurns.shift();
    state.appTurnInFlight = true;
    // Bounded: a backend that echoes the words differently never clears its entry, and only the newest few can still play back.
    state.appTurnTexts.push(item);
    if (state.appTurnTexts.length > APP_TURN_TEXTS_CAP) state.appTurnTexts.shift();
    // Kept beside the maintenance turns once the session took it, so the line is marked as the app's when the conversation
    // is read back. A refused one leaves no record (spec 45 E7), and its retry writes its own.
    const remember = () => {
      const found = findSession(tag);
      if (!found || typeof ctx.recordAppTurn !== 'function') return;
      try { ctx.recordAppTurn({ sessionId: found.id, kind: item.by === 'agent' ? 'agent-prompt' : 'app', key: null, text: item.text, at: Date.now() }); } catch (err) {
        ctx.log.warn(`[agent-rpc] a message from the app was not recorded: ${err.message}`);
      }
    };
    send({ text: item.text, mode: 'prompt' }).then((res) => {
      // Taken, or in the pipe and read once the runtime gets to it: recorded even if the session ended meanwhile, so the
      // line reads back as the app's.
      if ((res && res.success !== false) || (res && (res.error === 'not started' || res.error === 'no answer'))) { remember(); return; }
      if (state.exited) return;
      state.appTurnInFlight = false;
      state.appTurnTexts = state.appTurnTexts.filter((t) => t !== item);
      state.appTurns.unshift(item);
      tellAppWait();
      ctx.log.info(`[agent-rpc] the session did not take a message from the app (${(res && res.error) || 'refused'}); it waits for the next idle edge`);
    });
  }
  function stillWanted(item) {
    try { return typeof item.wanted !== 'function' || item.wanted() !== false; } catch { return true; }
  }
  state.queueAppTurn = (text, wanted, by = null) => {
    state.appTurns.push({ text, wanted, by });
    deliverAppTurn();
  };
  // What the view is told of the messages that wait (#944), as part of the held queue's answer: how many, and what they
  // wait for: `stopped` (the user's next prompt), `draft` (an empty input), `held` (the user's own queued prompts) or `free`
  // (the running turn, a question). Null when none waits; one its sender no longer wants does not count.
  function appWaitView() {
    state.appTurns = state.appTurns.filter(stillWanted);
    if (!state.appTurns.length) return null;
    return { count: state.appTurns.length, reason: state.appTurnsPaused ? 'stopped' : state.draft ? 'draft' : state.held.length ? 'held' : 'free' };
  }
  // Told only when the answer moved: this is asked at every moment the session may have become free.
  function tellAppWait() {
    if (!state.exited && JSON.stringify(appWaitView()) !== state.appWaitTold) tellHeld();
  }
  state.tellAppWait = tellAppWait;

  function report(kind, extra) {
    const found = findSession(tag);
    if (!found || typeof ctx.deliverBindSignal !== 'function') return;
    const pending = state.queue.steering.length + state.queue.followUp.length > 0;
    // A maintenance turn is nobody's work to come back to (spec 45, E8): the delivery raises no attention for it. A question
    // still does, because a session blocked on one holds the user's prompts behind it.
    const quiet = state.maintenance && !state.maintenance.manual && kind !== 'waiting' ? { quiet: true } : {};
    try { ctx.deliverBindSignal(found.id, { kind, pending, ...quiet, ...(extra || {}) }); } catch (err) {
      ctx.log.warn(`[agent-rpc] state not delivered: ${err.message}`);
    }
  }

  state.report = report;

  // A subagent's exact start or end (#769), through the one delivery path a terminal binding's edges take — never
  // as a busy edge of the session, and without the queue report `report` adds. An end goes to the session id its
  // start went out under: the view files the agent under that parent, and a re-key in between (`/clear`) would
  // otherwise leave the start standing there for good.
  function deliverSubagentEdge(agentId, live) {
    if (typeof ctx.deliverBindSignal !== 'function') return;
    let sessionId;
    if (live) {
      const found = findSession(tag);
      if (!found) return;
      sessionId = found.id;
      state.liveSubagents.set(agentId, sessionId);
    } else {
      sessionId = state.liveSubagents.get(agentId);
      state.liveSubagents.delete(agentId);
      if (!sessionId) return;
    }
    try { ctx.deliverBindSignal(sessionId, { kind: live ? 'subagent-start' : 'subagent-stop', agent_id: agentId }); } catch (err) {
      ctx.log.warn(`[agent-rpc] subagent edge not delivered: ${err.message}`);
    }
  }

  // The owed-turn count, kept at the busy edges (`turnQueueOf`). A turn beginning is the one fact that proves
  // a queued line ran, so it takes one off. A count that no turn ever answers — a line the runtime folded
  // into the running turn after all — is dropped once the session has stayed idle for OWED_GRACE_MS, so a
  // miscount costs one late "finished" and never holds every later one.
  function noteTurnEdge(busy) {
    if (state.owedTimer) { clearTimeout(state.owedTimer); state.owedTimer = null; }
    if (busy) {
      state.turnStartedAt = Date.now();
      if (state.owed > 0) state.owed -= 1;
      return;
    }
    if (state.owed > 0) {
      state.owedTimer = setTimeout(() => { state.owedTimer = null; state.owed = 0; deliverShellCarry(); }, OWED_GRACE_MS);
      if (typeof state.owedTimer.unref === 'function') state.owedTimer.unref();
    }
  }

  // Questions Pi stopped waiting on — a run that settled, a process that ended — are closed here too, or
  // every later mount would draw a dialog nobody can answer any more. A `lasting` question belongs to
  // something outside the run (a command the user typed) and Pi keeps waiting on it, so a settled run leaves
  // it open; only the process ending takes it.
  function dropAsks({ keepLasting = false } = {}) {
    for (const [id, request] of state.asks) {
      if (keepLasting && request && request.lasting) continue;
      sendOp(state, { op: 'answered', id });
      state.asks.delete(id);
      noteAskSettled(state, id);
    }
  }

  // An approval the user already gave (#731): the backend decides from the session's mode, what was allowed for
  // this session and the project's rules (`approvalAutoAnswer`), and the core answers it without drawing a card.
  // What those three hold is kept by `app/approval-memory.js`; what they mean is the backend's.
  function autoAnswer(request) {
    if (!request || request.kind !== 'approval' || typeof rpc.approvalAutoAnswer !== 'function') return false;
    // A task session's asks are the user's every time (spec 41 E20): nothing allowed earlier answers them.
    if (!usesApprovalMemory(state)) return false;
    const memo = ctx.approvalMemory && state.backendId ? ctx.approvalMemory : null;
    const found = findSession(tag);
    const memory = {
      mode: state.mode ? state.mode.id : null,
      sessionKeys: memo && found ? memo.sessionKeys(state.backendId, found.id) : new Set(),
      projectRules: memo && rpc.approvalRulesOption ? memo.projectRules(state.backendId, state.cwd, rpc.approvalRulesOption) : [],
    };
    let answer = null;
    try { answer = rpc.approvalAutoAnswer(request, memory); } catch (err) {
      ctx.log.warn(`[agent-rpc] the backend could not judge an approval: ${err.message}`);
    }
    if (!answer || !write(rpc.answerCommand(request.id, answer, request))) return false;
    ctx.log.debug(`[agent-rpc] approval of ${request.tool || 'a call'} answered from what was already allowed`);
    return true;
  }
  state.autoAnswer = autoAnswer;

  function handleOp(op) {
    // A compaction the idle timer started: nobody asked, so its notices stay out of the view, a refusal's error above all.
    // The answer to the command carries the outcome to whoever started it (`maintain`).
    if (op.op === 'notice' && op.about === 'compaction' && state.maintenance && state.maintenance.endsBy === 'answer') return;
    switch (op.op) {
      case 'compacted':
        // The runtime's word that a compaction took place (spec 45). It confirms an idle compaction that names it as its
        // `confirmedBy`; the view has its notice already, so nothing goes on.
        if (state.maintenance && state.maintenance.confirmedBy === op.op) state.maintenance.confirmed = true;
        state.contextStale = true;
        state.compactedAt = Date.now();
        return;
      case 'partial':
        // Coalesced: only the newest partial matters, and the timer bounds how long it may wait.
        state.partialOp = op;
        if (!state.partialTimer) {
          state.partialTimer = setTimeout(flushPartial, PARTIAL_INTERVAL_MS);
          if (typeof state.partialTimer.unref === 'function') state.partialTimer.unref();
        }
        return;
      case 'localCommand': {
        // A shell line writes a delta at a time and every op carries the whole output so far, so it is
        // coalesced exactly as the streamed turn above is. Without it `!npm test` sends one full-buffer
        // message and costs one full re-render per delta, which `ping -n 6` is far too quiet to show.
        //
        // Two things are decided here rather than in the backend, because both are about THIS process's
        // own bookkeeping: an op for a line this process did not start is dropped — nothing would ever
        // end it, so the view would keep offering Stop for it forever — and the command TEXT is stamped
        // on, so a view that mounts mid-command draws the line complete.
        const command = state.localCommands.get(op.id);
        if (command === undefined) return;
        state.localOps.set(op.id, { ...op, command });
        if (!state.localTimer) {
          state.localTimer = setTimeout(flushLocalOps, PARTIAL_INTERVAL_MS);
          if (typeof state.localTimer.unref === 'function') state.localTimer.unref();
        }
        return;
      }
      case 'busy':
        flushPartial();
        if (state.busy === op.busy) return;
        state.busy = op.busy;
        if (state.observer) notifyObserver(state, 'onBusy', op.busy, op.busy ? null : (op.outcome || null));
        // A maintenance turn leaves both in place (spec 45, O4): nothing the user sees has moved on.
        if (op.busy && !state.maintenance) state.suggestion = null;
        // What the start said is about the start: once a turn runs, a later attach would draw it under turns it
        // no longer belongs to (#754 verifier F4).
        if (op.busy && !state.maintenance) state.startNotices = [];
        noteTurnEdge(op.busy);
        ctx.log.info(`[agent-rpc] session=${(findSession(tag) || {}).id || tag.slice(0, 8)} → ${op.busy ? 'BUSY' : 'IDLE'}`);
        // `turn_start` because an RPC `agent_start` IS a turn beginning — the one fact that releases a
        // held "finished" (#495) — and only the start says so, never the settle.
        report(op.busy ? 'busy' : 'idle', op.busy ? { turn_start: true } : undefined);
        const quietEdge = Boolean(state.maintenance && !state.maintenance.manual);
        // Whether an action that names its confirming op got it before its end; `null` where it names none.
        const confirmed = !op.busy && state.maintenance && state.maintenance.confirmedBy ? state.maintenance.confirmed === true : null;
        if (!op.busy) {
          dropAsks({ keepLasting: true });
          // Still waiting on a question that outlived the run: the session is waiting on the user, not idle.
          const open = state.asks.values().next().value;
          if (open) report('waiting', { prompt_kind: open.method });
        }
        sendOp(state, quietEdge ? { ...op, maintenance: true } : op);
        // Either edge ends a held prompt's flight: it started, or the turn it would have started is over. An app turn's too.
        state.heldInFlight = false;
        state.appTurnInFlight = false;
        clearTurnGap();
        if (!op.busy && state.maintenance && state.maintenance.endsBy === 'idle') state.maintenance = null;
        // A paused queue that has run empty has nothing left to pause — unless steers may still move into it (#995).
        if (!op.busy && !state.held.length && !state.steersMoving && state.heldPaused) { state.heldPaused = false; tellHeld(); }
        // Before anything held goes out: a held prompt's own busy edge must not reach the idle schedule ahead of the end of
        // the turn it follows.
        maintenanceEdge(op.busy ? 'busy' : 'idle', quietEdge, confirmed);
        if (!op.busy) { followIdentity(); followContext(); flushHeld(); deliverShellCarry(); }
        return;
      case 'suggestion':
        // A next prompt the runtime proposes (#693). Kept until a turn starts, so a view mounted meanwhile
        // offers it too.
        state.suggestion = typeof op.text === 'string' ? op.text : null;
        flushPartial();
        sendOp(state, op);
        return;
      case 'context':
        // A runtime that announces its fill instead of being asked for it (#734). Kept for a view that mounts later.
        if (op.context) drawContext(op.context);
        return;
      case 'mode':
        // The permission mode the runtime is in now (#696) — kept for a view that mounts later.
        state.mode = op.mode || null;
        flushPartial();
        sendOp(state, op);
        return;
      case 'tasks':
        // What runs in the background (#691): the view draws the list, and the main window's sidebar counts it
        // for a session whose view it may not hold.
        state.tasks = Array.isArray(op.tasks) ? op.tasks : [];
        flushPartial();
        sendOp(state, op);
        announceBackground(state);
        return;
      case 'subagent': {
        // A subagent's exact start or end (#769). It goes the way a terminal session's SubagentStart /
        // SubagentStop hooks go, through the one delivery path, and never as a busy edge of the session.
        if (!op.agentId) return;
        deliverSubagentEdge(String(op.agentId), !!op.live);
        return;
      }
      case 'queue': {
        const before = state.queue.steering;
        state.queue = { steering: op.steering || [], followUp: op.followUp || [] };
        flushPartial();
        sendOp(state, op);
        followSteerQueue(before);
        return;
      }
      case 'steer-settled':
        // A steer left the runtime's queue (#995): delivered, or taken back (`withdrawn`). Nothing is drawn for it.
        settleSteer(op.id, op.withdrawn === true);
        return;
      case 'ask':
        // A core observer answers first (spec 39: a review refuses every ask): written to the runtime, never drawn,
        // never remembered, never reported as waiting.
        if (state.observer && op.request) {
          const answer = notifyObserver(state, 'onAsk', op.request);
          if (answer != null) {
            flushPartial();
            if (write(rpc.answerCommand(op.request.id, answer, op.request))) return;
            // Not written: the question is still open, so it goes on to the card like any other.
            ctx.log.warn('[agent-rpc] an observer answer could not be written');
          }
        }
        if (autoAnswer(op.request)) return;
        state.asks.set(op.request.id, op.request);
        flushPartial();
        // The question takes a maintenance turn over: what it already folded is drawn again (#855).
        // Only an ask the backend flags as a question or plan approval (`request.asksUser`) does; a permission ask keeps the turn folded.
        if (state.maintenance && state.maintenance.endsBy === 'idle' && op.request.asksUser === true) unfoldWarmTurn();
        takeOverWarmTurn();
        // A session blocked on a question is waiting on the user, which the inbox has to hear about —
        // the same edge a terminal's binding posts for an extension's prompt (#529).
        report('waiting', { prompt_kind: op.request.method });
        sendOp(state, op);
        return;
      case 'figures':
        // The user asked the session for its own figures. The backend says only THAT it was asked — what
        // the numbers are, and what they are called, is a question only its protocol can put to the
        // runtime, so the core sends what the backend hands it and draws the sentence it gets back. Not
        // awaited: an answer that never comes must not hold the stream this runs on.
        flushPartial();
        if (typeof rpc.statsCommand !== 'function' || typeof rpc.statsNotice !== 'function') return;
        request(rpc.statsCommand).then((res) => {
          // The backend words an unanswered request too, so there is no silent branch here: a command that
          // draws nothing at all reads as one that did not run.
          const notice = rpc.statsNotice(res);
          if (notice && notice.text) sendOp(state, { op: 'notice', level: notice.level || 'info', text: notice.text });
        }).catch((err) => ctx.log.warn(`[agent-rpc] the session's figures were not reported: ${err.message}`));
        return;
      case 'exportFile': {
        // The user asked for a file of this session. WHERE it goes is the app's question and nobody
        // else's; what it is called and what is in it are the runtime's. Not awaited, for the same
        // reason the figures are not: an answer that never comes must not hold this stream.
        flushPartial();
        if (typeof rpc.exportCommand !== 'function' || typeof rpc.exportNotice !== 'function') return;
        const found = findSession(tag);
        const target = exportTarget(rpc, state, (found && found.id) || tag, op.args);
        if (!target) {
          sendOp(state, { op: 'notice', level: 'error', text: 'Switchboard could not decide where to write the file.' });
          return;
        }
        request((id) => rpc.exportCommand(id, { outputPath: target })).then((res) => {
          const notice = rpc.exportNotice(res);
          if (!notice || !notice.text) return;
          // The runtime may answer a path relative to its own directory, so it is resolved before it is
          // offered — a button that opens a path this process would resolve against ITS cwd opens
          // whatever happens to sit there.
          const file = notice.path ? path.resolve(state.cwd || process.cwd(), String(notice.path)) : '';
          sendOp(state, {
            op: 'notice',
            level: notice.level || 'info',
            text: notice.text,
            ...(file ? { files: [{ path: file, label: 'Open the file' }] } : {}),
          });
        }).catch((err) => ctx.log.warn(`[agent-rpc] the session was not written to a file: ${err.message}`));
        return;
      }
      case 'shell': {
        // The user asked to run a shell line. The runtime runs it, because its own shell is what books the
        // output into the session's context — the next prompt then carries it to the model. This process
        // only starts it, says so on screen, and remembers that one is running so Stop can reach it.
        //
        // A runtime with no shell command of its own (#786) declares `shellLineResult` instead, and the line
        // runs HERE — see `runInApp` below and `./agent-shell.js`. The composer check and the first op are the
        // same for both.
        flushPartial();
        const inApp = typeof rpc.shellCommand !== 'function' && typeof rpc.shellLineResult === 'function';
        if (!inApp && (typeof rpc.shellCommand !== 'function' || typeof rpc.shellResult !== 'function')) return;
        const command = String(op.command || '');
        if (!command) return;
        // Only a line this window's composer sent — see `noteComposerLine`. A turn written into the
        // session from somewhere else says so rather than running, because what it asked for is a
        // command and refusing it silently would read as the app losing the line.
        if (!state.composerLines.delete(command)) {
          sendOp(state, {
            op: 'notice',
            level: 'warning',
            text: 'A shell line only runs when it is typed here. This one arrived with a message sent into the session, so it was not run.',
          });
          return;
        }
        const id = crypto.randomUUID();
        state.localCommands.set(id, command);
        // Said before the request goes out, so a command that takes a minute has something on screen from
        // the first frame rather than from its last.
        sendOp(state, { op: 'localCommand', id, command, status: 'running', output: '' });
        if (inApp) { runInApp(id, command); return; }
        request(() => rpc.shellCommand(id, { command }), { id, timeoutMs: 0 }).then((res) => {
          state.localCommands.delete(id);
          // Whatever was still waiting to be drawn for this line is dropped rather than sent: the result
          // below carries the whole output, so flushing first would draw the same text twice.
          state.localOps.delete(id);
          const result = rpc.shellResult(res);
          sendOp(state, { op: 'localCommand', id, command, status: result.status, output: result.output });
        }).catch((err) => {
          state.localCommands.delete(id);
          state.localOps.delete(id);
          ctx.log.warn(`[agent-rpc] a shell line did not report back: ${err.message}`);
        });
        return;
      }
      case 'lastReply':
        // The user asked for the agent's last reply on the clipboard. The runtime hands back the text,
        // this process does the copying — a clipboard belongs to the machine rather than to a session —
        // and the backend words what happened, whichever way it went, so there is one sentence-writer.
        flushPartial();
        if (typeof rpc.lastReplyCommand !== 'function' || typeof rpc.lastReplyText !== 'function'
          || typeof rpc.copiedNotice !== 'function') return;
        request(rpc.lastReplyCommand).then(async (res) => {
          const text = rpc.lastReplyText(res);
          let copied = false;
          if (text != null && ctx.clipboard && typeof ctx.clipboard.writeText === 'function') {
            // Awaited: the main-process writeText is async since Electron 44, and the notice must tell the truth.
            try { await ctx.clipboard.writeText(String(text)); copied = true; } catch { copied = false; }
          }
          const notice = rpc.copiedNotice({ text, copied });
          if (notice && notice.text) sendOp(state, { op: 'notice', level: notice.level || 'info', text: notice.text });
        }).catch((err) => ctx.log.warn(`[agent-rpc] the last reply was not copied: ${err.message}`));
        return;
      case 'branchTree':
        // The user asked for the session's branch tree (#646). Read over the protocol and handed to the view
        // as the backend's neutral rows; not awaited, like the figures.
        flushPartial();
        if (typeof rpc.treeCommand !== 'function' || typeof rpc.treeRows !== 'function') return;
        request(rpc.treeCommand).then((res) => {
          const tree = rpc.treeRows(res);
          if (!tree) { sendOp(state, { op: 'notice', level: 'warning', text: 'The session did not send its branch tree.' }); return; }
          sendOp(state, { op: 'branchTree', rows: tree.rows || [], truncated: !!tree.truncated });
        }).catch((err) => ctx.log.warn(`[agent-rpc] the branch tree was not read: ${err.message}`));
        return;
      case 'servers':
        // The user asked which MCP servers the session has (#719). Read over the protocol and handed to the view
        // as neutral rows, which it opens as a manager (#728) — asked again and acted on through `listServers`
        // and `serverAction`. Not awaited, like the figures, and nothing is appended: a list in the conversation
        // would be stale the moment a server moved.
        flushPartial();
        if (!hasServerSource(rpc) || typeof rpc.serverList !== 'function') return;
        readServers(state).then((list) => {
          if (!list) { sendOp(state, { op: 'notice', level: 'warning', text: 'The session did not list its MCP servers.' }); return; }
          sendOp(state, { op: 'servers', list: withReloadFlag(state.handle.sessionId(), list) });
        }).catch((err) => ctx.log.warn(`[agent-rpc] the MCP servers were not read: ${err.message}`));
        return;
      case 'skills':
      case 'model':
        sendOp(state, { op: 'openControl', kind: op.op });
        return;
      case 'status':
        sendOp(state, { op: 'notice', level: 'info', text: `Model: ${(state.context && state.context.model) || 'default'} · Mode: ${(state.mode && state.mode.label) || 'default'}` });
        return;
      case 'cwd':
        sendOp(state, { op: 'notice', level: 'info', text: state.cwd });
        return;
      case 'help':
        if (typeof rpc.commandsNow !== 'function') return;
        sendOp(state, { op: 'notice', level: 'info', text: `Available commands: ${rpc.commandsNow().map(c => `/${c.name}`).join(', ')}` });
        return;
      case 'navigated': {
        // A move this process asked for (`navigateBranch`) is done. Only ours: the token is what says so.
        // The leaf moving is not a turn, so nothing else in the stream would redraw the conversation — the
        // runtime's own snapshot is read again and replaces it, the way an attach does.
        if (!state.navigations.delete(op.token)) return;
        flushPartial();
        const notice = typeof rpc.navigatedNotice === 'function' ? rpc.navigatedNotice(op) : null;
        const tell = () => { if (notice && notice.text) sendOp(state, { op: 'notice', level: notice.level || 'info', text: notice.text }); };
        if (!op.ok || typeof rpc.messagesCommand !== 'function') { tell(); return; }
        request(rpc.messagesCommand).then((res) => {
          // Through `handleOp`, like every reset: an attach reading the transcript counts them.
          if (res && res.success !== false) handleOp({ op: 'reset', entries: rpc.entriesFromMessages(res, { cwd: state.cwd }) });
          else sendOp(state, { op: 'notice', level: 'warning', text: 'The session switched, but its conversation could not be read again. Reopen the tab to see it.' });
          // A user message the user picked comes back for editing, into the input (owner decision T8).
          if (op.draft) sendOp(state, { op: 'draft', text: op.draft });
          tell();
        }).catch((err) => ctx.log.warn(`[agent-rpc] the conversation was not read after a switch: ${err.message}`));
        return;
      }
      case 'answered':
        // The runtime stopped waiting on a question by itself (a login whose browser callback won). Only a
        // question still open is closed, and the session leaves "waiting" the way `answerAsk` lets it go.
        if (!state.asks.has(op.id)) return;
        state.asks.delete(op.id);
        noteAskSettled(state, op.id);
        flushPartial();
        sendOp(state, op);
        if (!state.asks.size) report(state.busy ? 'busy' : 'idle');
        flushHeld();
        deliverShellCarry();
        return;
      case 'identity':
        // The runtime announced the session it is on now. Nothing is drawn for it: the re-key tells the
        // renderer through the path every re-key takes.
        flushPartial();
        adoptIdentity(op.sessionId);
        return;
      case 'append': {
        flushPartial();
        // A backend that can name an entry has the name stamped on the op, so a view that took the entry from
        // a transcript snapshot can tell the op for it apart from a new one (see `attachFromTranscript`).
        const split = splitTaskOutput(op.entry);
        if (split) op = { ...op, entry: settleTaskOutput(state, split, statSizeSync(split.file)) };
        // A maintenance turn's prompt played back (spec 45, O5) and its reply text, while it runs. Nothing else: a compaction's
        // summary stays visible, and a line of the user's that enters the turn ends the maintenance first (`takeOverWarmTurn`).
        // The line of a compaction the session's agent asked for (#963) is neither the user's nor the idle schedule's.
        if (state.maintenance && state.maintenance.by === 'agent') {
          if (op.entry && op.entry.prompt === true) op = { ...op, entry: { ...op.entry, appTurn: true, appTurnBy: 'agent-compact' } };
        } else if (state.maintenance && !state.maintenance.manual && maintenanceEntry(rpc, op.entry)) op = { ...op, entry: { ...op.entry, maintenance: true } };
        // A message the app sent (#941), played back: its prompt line is the app's, by its exact words.
        else if (state.appTurnTexts.length && op.entry && op.entry.prompt === true && typeof rpc.promptTextOf === 'function') {
          const said = rpc.promptTextOf(op.entry);
          const at = state.appTurnTexts.findIndex((t) => t.text === said);
          if (at >= 0) {
            const [{ by }] = state.appTurnTexts.splice(at, 1);
            op = { ...op, entry: { ...op.entry, appTurn: true, ...(by ? { appTurnBy: by } : {}) } };
          }
        }
        op = withRestorePoint(rpc, op);
        state.documents.note(op.entry);
        const key = typeof rpc.entryKey === 'function' && op.entry ? rpc.entryKey(op.entry) : null;
        if (key) {
          state.recentAppends.push(op.entry);
          if (state.recentAppends.length > RECENT_APPENDS_CAP) state.recentAppends.shift();
          // A steer played back is delivered (#995): it leaves the waiting list before its line is drawn, never after.
          settleSteer(key);
        }
        sendOp(state, key ? { ...op, key: String(key) } : op);
        if (state.observer) {
          let text = null;
          try { text = typeof rpc.assistantTextOf === 'function' ? rpc.assistantTextOf(op.entry) : null; } catch (err) {
            ctx.log.warn(`[agent-rpc] the backend could not read an entry's text: ${err.message}`);
          }
          notifyObserver(state, 'onEntry', op.entry, typeof text === 'string' ? text : null);
        }
        // A finished entry inside a turn is where the context has grown (#697).
        if (state.busy) followContextSoon();
        return;
      }
      case 'reset':
        // The whole conversation was replaced; what was kept for an attach describes the old one, and an
        // attach reading the file right now has to know its read may predate this.
        state.recentAppends = [];
        state.resets += 1;
        // A shell line run in the old conversation is not context for the new one (`/clear`).
        state.shellCarry = [];
        // The conversation was replaced: the documents it held are the old one's, the new one's come with it.
        state.documents.clear();
        state.documents.noteAll(op.entries);
        flushPartial();
        sendOp(state, Array.isArray(op.entries) ? { ...op, entries: stampRestorePoints(rpc, op.entries) } : op);
        return;
      default:
        flushPartial();
        sendOp(state, op);
    }
  }

  // Strict JSONL: records end at LF and nothing else. Node's readline also splits on U+2028/U+2029, which are
  // legal inside a JSON string, so it is not used — Pi's own RPC document says the same.
  // A line can be megabytes of images (#734), so the pieces of one under way are joined once, at its end, and only what
  // just came is searched for that end.
  let pieces = [];
  let unread = ''; // the lines behind one whose handling threw
  child.stdout.setEncoding('utf8');
  // Measured (#707): every line of a turn is parsed and translated here, on main.
  child.stdout.on('data', measured('agent-rpc:output', (chunk) => {
    if (ctx.getAppQuitting && ctx.getAppQuitting()) return;
    let rest = unread + chunk;
    let nl;
    while ((nl = rest.indexOf('\n')) !== -1) {
      pieces.push(rest.slice(0, nl));
      rest = unread = rest.slice(nl + 1);
      let line = pieces.join('');
      pieces = [];
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { ctx.log.debug(`[agent-rpc] unreadable line (${line.length} bytes)`); continue; }
      // Is this line the answer to a request of ours? Only the backend can tell: every runtime spells a
      // response and the id it carries its own way. `payload` is what the waiting caller receives, and it
      // carries `success: false` with an `error` when the runtime refused.
      let answer = null;
      try { answer = rpc.responseOf(msg); } catch (err) { ctx.log.warn(`[agent-rpc] response check failed: ${err.message}`); }
      if (answer) {
        state.answered = true;
        const waiting = answer.id != null ? state.pending.get(String(answer.id)) : null;
        if (waiting) {
          clearTimeout(waiting.timer);
          state.pending.delete(String(answer.id));
          // The op number at the moment the answer ARRIVED, not when its reader resumes: the rest of this
          // chunk is parsed and sent before the awaiting code runs, and those ops are newer than the answer.
          flushPartial();
          waiting.resolve({ ...(answer.payload || {}), _seq: state.seq });
        }
        continue;
      }
      // The figures of the last model call, which is all the idle schedule asks of a turn (spec 45, "Hit check").
      if (typeof rpc.usageOf === 'function') {
        const usage = rpc.usageOf(msg);
        if (usage) state.lastUsage = usage;
      }
      let ops = [];
      try { ops = state.decoder.decode(msg) || []; } catch (err) { ctx.log.warn(`[agent-rpc] decode failed: ${err.message}`); }
      for (const op of ops) handleOp(op);
    }
    unread = '';
    if (rest) pieces.push(rest);
  }));

  // Kept for the log only. Stderr is the child's own voice and can name any path on the machine, so it is
  // never sent to a window (#444) — the exit notice says what happened in words of our own.
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    state.stderrTail = (state.stderrTail + chunk).slice(-2000);
  });
  child.stdin.on('error', () => { /* the child went away; the exit handler says so */ });
  child.on('exit', (code, signal) => {
    if (state.exited) return;
    state.exited = true;
    if (state.endBootstrap) state.endBootstrap(false);
    maintenanceEdge('exit');
    flushPartial();
    if (state.contextTimer) { clearTimeout(state.contextTimer); state.contextTimer = null; }
    if (state.contextSettleTimer) { clearTimeout(state.contextSettleTimer); state.contextSettleTimer = null; }
    dropAsks();
    // Held prompts never reached the runtime: each goes back to the input rather than vanishing with the process.
    // With their images, through the view's own take-back — they were never offered to the session, so the
    // "did not take this message" of an `unsent` would be the wrong sentence.
    // A steer the runtime never delivered comes back the same way, in front of them (#995).
    const back = [...state.steers.splice(0), ...state.held.splice(0)].map(givenBack);
    state.heldPaused = false;
    state.heldInFlight = false;
    clearTurnGap();
    state.maintenance = null;
    state.reloading = false;
    if (back.length) sendOp(state, { op: 'held-back', items: back });
    sendOp(state, { op: 'held', items: [], steers: [], paused: false, app: null });
    // A background task does not outlive the process that ran it; the sidebar stops counting it (#691).
    if (state.tasks.length) { state.tasks = []; announceBackground(state); }
    // …and neither does a subagent (#769): an edge that said "started" is closed here, because the end the
    // runtime would have stated cannot come any more.
    for (const agentId of [...state.liveSubagents.keys()]) deliverSubagentEdge(agentId, false);
    // …nor a shell line this process ran for it (#786): nobody could stop it any more, and its output has no turn
    // left to go to.
    for (const run of state.shellRuns.values()) run.stop();
    state.shellCarry = [];
    for (const [, waiting] of state.pending) { clearTimeout(waiting.timer); waiting.resolve({ success: false, error: 'exited' }); }
    state.pending.clear();
    if (state.stderrTail.trim()) ctx.log.info(`[agent-rpc] stderr before exit: ${state.stderrTail.trim().slice(-600)}`);
    const exitCode = code == null ? (signal ? 1 : 0) : code;
    for (const h of exitHandlers) { try { h({ exitCode }); } catch (err) { ctx.log.warn(`[agent-rpc] exit handler failed: ${err.message}`); } }
    if (state.observer) notifyObserver(state, 'onExit', { exitCode });
  });

  // Text followed by a carriage return is a turn; ESC or Ctrl+C on their own stop the running one. See the
  // header for why this is not a stub. A carriage return INSIDE a bracketed paste is text, as it is to a
  // terminal — a pasted CRLF block must not be cut into several turns. Text written without a return waits
  // in `typed` for the one that follows it, which is how the trigger watcher sends: the text, then `\r`.
  function writeKeys(data) {
    const raw = String(data == null ? '' : data);
    if (raw === '\x1b' || raw === '\x03') { request(rpc.abortCommand); return; }
    let i = 0;
    while (i < raw.length) {
      if (raw.startsWith('\x1b[200~', i)) { state.inPaste = true; i += 6; continue; }
      if (raw.startsWith('\x1b[201~', i)) { state.inPaste = false; i += 6; continue; }
      const ch = raw[i++];
      if (ch === '\r' && !state.inPaste) {
        const turn = state.typed.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
        state.typed = '';
        if (turn.trim()) handBackIfRefused(turn, send({ text: turn, mode: 'prompt' }));
      } else {
        state.typed += ch;   // a pasted \r stays until the line endings are folded below
      }
    }
    state.typed = state.typed.replace(/\r\n?/g, '\n');
  }

  // A runtime that ACKNOWLEDGES a turn answers its line like any request, and a refusal comes back as one.
  // One that does not (`sendAcknowledged: false`) never answers a turn line at all, so waiting for an answer
  // would time every turn out as "no answer" while the runtime works on it. There the write IS the send,
  // and — since nothing in such a stream says a turn began — the write is also the moment the session turns
  // busy. A line written while a turn runs (a steer, a follow-up) changes nothing about that.
  //
  // A turn carries the shell lines run since the last one (`carryFor`, #786), and they are spent once the line
  // is written — or, for a runtime that answers, once it took it. `carryOnly` is the turn that carries nothing
  // else (`deliverShellCarry`, #788).
  //
  // `id` is the line's own, for a steer that may be withdrawn by it (#995); every other line gets one here.
  function send({ text, mode, images, skill, carryOnly, id: lineId = crypto.randomUUID() }) {
    // A line nobody answers is written, not requested, so it waits for the handshake here rather than in `request`.
    if (state.boot && rpc.sendAcknowledged === false) {
      return state.boot.then(ok => (ok ? send({ text, mode, images, skill, carryOnly, id: lineId }) : { success: false, error: 'not running' }));
    }
    // A line from anyone else entering a warm turn (a steer, a trigger) makes the turn theirs, so it is no longer quiet.
    takeOverWarmTurn();
    state.linesSent = (state.linesSent || 0) + 1;
    const shellLines = carryOnly ? (state.shellCarry.length ? state.shellCarry.slice() : null) : carryFor(text, mode);
    if (carryOnly && !shellLines) return Promise.resolve({ success: false, error: 'nothing to carry' });
    const spend = () => { if (shellLines) state.shellCarry = state.shellCarry.filter(l => !shellLines.includes(l)); };
    const carried = shellLines ? { shellLines } : {};
    if (rpc.sendAcknowledged === false) {
      const wasBusy = state.busy;
      if (!write(rpc.sendCommand({ id: lineId, text, mode, busy: wasBusy, images, skill, ...carried }))) {
        return Promise.resolve({ success: false, error: 'not running' });
      }
      spend();
      // A turn line written while one runs is a turn the runtime now owes (`turnQueueOf`). A steer is not:
      // it goes into the running turn and starts none of its own.
      if (wasBusy && mode !== 'steer') state.owed += 1;
      if (!wasBusy) handleOp({ op: 'busy', busy: true });
      return Promise.resolve({ success: true });
    }
    // Only the line that opened the gap settles it: a steer's answer says nothing about a prompt's turn.
    const gap = !state.busy && !state.turnInFlight && mode === 'prompt' ? openTurnGap() : null;
    return request((id) => rpc.sendCommand({ id, text, mode, busy: state.busy, images, skill, ...carried }), { id: lineId }).then((res) => {
      if (res && res.success !== false) spend();
      if (gap) settleTurnGap(res, gap);
      return res;
    });
  }

  // Someone else's line entered a warm turn, or the turn has asked the user something: it is no longer nobody's work, so it
  // stops being quiet, and what a turn normally clears at its start is cleared now.
  // The reply text a warm turn already folded is drawn plainly: the view un-folds the entries of the running turn, and what an
  // attach would replay from memory loses its mark too. The turn's prompt stays folded.
  function unfoldWarmTurn() {
    state.recentAppends = state.recentAppends.map((e) => (e && e.maintenance === true && e.prompt !== true ? { ...e, maintenance: false } : e));
    sendOp(state, { op: 'unfold' });
  }

  function takeOverWarmTurn() {
    if (!state.maintenance || state.maintenance.endsBy !== 'idle') return;
    state.maintenance = null;
    state.suggestion = null;
    state.startNotices = [];
    if (state.busy) report('busy', { turn_start: true });
  }

  function openTurnGap() {
    state.turnInFlight = true;
    state.turnGap = (state.turnGap || 0) + 1;
    return state.turnGap;
  }

  function clearTurnGap() {
    if (state.turnStartTimer) { clearTimeout(state.turnStartTimer); state.turnStartTimer = null; }
    state.turnInFlight = false;
  }

  // No turn came for the line in the gap: everything waiting on one moves on.
  function noTurnCame() {
    clearTurnGap();
    state.heldInFlight = false;
    state.appTurnInFlight = false;
    if (state.maintenance && state.maintenance.endsBy === 'idle' && !state.busy) { endMaintenance(); return; }
    flushHeld();
    deliverShellCarry();
  }

  // What the answer to the line in the gap means. A refusal, or a runtime that does not say, goes back to writing the next
  // prompt: at worst the runtime refuses that one. A turn on its way (`answerStartsTurn` true) gets a bounded wait, as does
  // a line with no answer yet, which is still in the pipe, and a maintenance turn on a runtime that does not say: a turn
  // that never begins must not hold the user's prompts for good.
  function settleTurnGap(res, gap) {
    if (!state.turnInFlight || gap !== state.turnGap) return;
    const answered = res && res.success !== false;
    const unanswered = res && (res.error === 'no answer' || res.error === 'not started');
    const starts = answered && typeof rpc.answerStartsTurn === 'function' ? rpc.answerStartsTurn(res) : null;
    if (starts === false) { noTurnCame(); return; }
    if (starts === true || unanswered || (answered && state.maintenance)) {
      if (state.turnStartTimer) clearTimeout(state.turnStartTimer);
      state.turnStartTimer = setTimeout(() => { if (!state.exited) noTurnCame(); }, TURN_START_WAIT_MS);
      if (typeof state.turnStartTimer.unref === 'function') state.turnStartTimer.unref();
      return;
    }
    clearTurnGap();
    flushHeld();
    deliverShellCarry();
  }

  // IDLE MAINTENANCE (spec 45). A turn or a compaction the app starts by itself, only when nothing else is going on. It
  // never goes through `sendTurn` or `send`: it must not be held and sent later as if the user had typed it, and it must
  // not take the user's finished shell lines with it. What the action is, and how it ends, is the backend's answer.
  function maintenanceOpen(manual = false) {
    if (state.exited || state.stopping || state.boot || state.busy || state.maintenance || state.reloading || state.restoring || state.turnInFlight) return false;
    // A review follows its one turn through the edges (spec 39), and a warm turn's edge would end the review.
    if (state.observer) return false;
    if (state.heldPaused || state.heldInFlight || state.held.length || state.asks.size) return false;
    // A steer that waits in an idle session (Pi, after a Stop) goes out with the next turn, which must not be a quiet one (#995).
    if (state.steers.length || state.steersMoving) return false;
    // A message from the app waits for the session to be free (#941): a warm turn now would only delay it. One its sender no
    // longer wants does not count, so a message nobody needs cannot keep the session from its maintenance.
    tellAppWait();
    if (state.appTurns.length || state.appTurnInFlight) return false;
    if (rpc.sendAcknowledged === false && state.owed > 0) return false;
    return (manual || !state.draft) && !state.shellRuns.size && !state.localCommands.size && !state.shellCarry.length;
  }
  state.maintenanceOpen = maintenanceOpen;

  // `cause` says why when it is not the action's own end: `rekey`, a conversation that moved under it.
  function endMaintenance(cause = null) {
    state.maintenance = null;
    maintenanceEdge('maintenance-ended', false, null, cause);
    flushHeld();
    deliverShellCarry();
  }

  // What the idle schedule hears. A throw there must not take the pipe's reader with it.
  // `confirmed` rides on the idle edge that ends an action naming a `confirmedBy` op: whether that op came.
  function maintenanceEdge(edge, quiet = false, confirmed = null, cause = null) {
    // Node can report the exit before the last of stdout is read, and a late line is no edge of a live session.
    if (!ctx.onMaintenanceEdge || (state.exited && edge !== 'exit')) return;
    try { ctx.onMaintenanceEdge({ edge, handle: state.handle, quiet, confirmed, cause }); } catch (err) {
      ctx.log.warn(`[agent-rpc] the idle schedule did not take an edge: ${err.message}`);
    }
  }

  // `by: 'agent'` (#963): the session's own agent asked for it. As quiet as the idle schedule's, but a draft does not hold it.
  function maintain({ action, instructions, manual = false, by = null } = {}) {
    if (typeof rpc.maintenanceCommand !== 'function') return Promise.resolve({ ok: false, reason: 'declined' });
    if (!maintenanceOpen(manual || by === 'agent')) return Promise.resolve({ ok: false, reason: 'blocked' });
    const id = crypto.randomUUID();
    const built = rpc.maintenanceCommand({ id, action, instructions });
    if (!built || !built.line) return Promise.resolve({ ok: false, reason: 'declined' });
    const { line, endsBy, key = null, text = null, confirmedBy = null } = built;
    state.maintenance = { action, endsBy, confirmedBy, confirmed: false, manual, by };
    if (rpc.sendAcknowledged === false) {
      if (!write(line)) { endMaintenance(); return Promise.resolve({ ok: false, reason: 'not running' }); }
      handleOp({ op: 'busy', busy: true });
      return Promise.resolve({ ok: true, key, text, endsBy });
    }
    const gap = endsBy === 'answer' ? null : openTurnGap();
    // An action that ends with its answer waits far longer than a request: Pi answers a compaction only when it is over, and
    // releasing held prompts sooner would send them into a compaction still running. One that hangs is told to stop (not
    // measured), and the user's prompts go on after that: at worst the runtime refuses them, which they can see.
    const waitMs = endsBy === 'answer' ? { timeoutMs: ANSWER_ENDED_WAIT_MS } : {};
    return request(() => line, { id, ...waitMs }).then((res) => {
      const ok = Boolean(res) && res.success !== false;
      const unanswered = Boolean(res) && (res.error === 'no answer' || res.error === 'not started');
      if (endsBy === 'answer') {
        if (ok) { followIdentity(); followContext(); }
        if (unanswered && typeof rpc.abortCommand === 'function') request(rpc.abortCommand);
        if (state.maintenance) endMaintenance();
      } else {
        settleTurnGap(res, gap);
        // Refused: no turn is coming, so no idle edge will end this one. Unanswered: the line is in the pipe, and the gap's
        // wait decides.
        if (!ok && !unanswered && state.maintenance) endMaintenance();
      }
      if (ok) return { ok: true, key, text, endsBy, data: res.data };
      return { ok: false, reason: (res && res.error) || 'refused', inPipe: unanswered, endsBy };
    });
  }
  state.maintain = maintain;
  // What the idle schedule holds of this session. The tag stays through a re-key; the id does not.
  state.handle = {
    tag,
    backendId,
    projectPath: cwd,
    env: () => state.env || null,
    sessionId: () => { const found = findSession(tag); return found ? found.id : null; },
    open: maintenanceOpen,
    maintain,
    usage: () => state.lastUsage || null,
    busy: () => state.busy,
    // Nothing is going on that a tool change under it would disturb: not busy, no open ask, nothing held (spec 50, O4).
    // A draft in the composer does not count; a review's turn is followed through the edges and is never reloaded under.
    settled: () => !(state.exited || state.stopping || state.boot || state.busy || state.maintenance || state.reloading || state.restoring || state.turnInFlight
      || state.observer || state.heldPaused || state.heldInFlight || state.held.length || state.asks.size),
    notice: (level, text) => { if (!state.exited) sendOp(state, { op: 'notice', level, text }); },
    reloadMcp: (plan) => reloadMcp(state.handle.sessionId(), plan),
    // The project's MCP rows the launch gave the backend (the reload's baseline), or null where the launch composed none.
    launchRows: () => state.mcpLaunchRows,
    linesSent: () => state.linesSent || 0,
    // Whether a maintenance action is still open: one its idle edge was to end can be over before `maintain` answers.
    maintaining: () => Boolean(state.maintenance),
    // What a compaction the agent asked for needs to know (#963): how often the user pressed Stop and whether they have sent
    // nothing since, how many prompts they sent, when a compaction was last seen, and the way its follow-up prompt goes out.
    stops: () => state.stops,
    stopped: () => state.appTurnsPaused,
    compactedAt: () => state.compactedAt,
    userTurns: () => state.userTurns,
    queueAgentTurn: (text, wanted) => { if (!state.exited) state.queueAppTurn(text, wanted, 'agent'); },
  };
  maintenanceEdge('start');

  // A turn written as keys — the seed prompt, the trigger watcher, a launcher — has nobody waiting on its
  // answer, so a refusal used to vanish (#648). The composer's own send reports back to the view that sent
  // it; this is the same for everything else: the text goes back into the view's input, unsent, with a line
  // saying so. A process that has ended says that itself, and a refusal then would only repeat it.
  function handBackIfRefused(text, pending) {
    pending.then((res) => {
      if (state.exited || (res && res.success !== false)) return;
      // A timeout is not a refusal: the line is still in the pipe and runs once the runtime reads it, so
      // handing it back would invite the user to send it twice. Only an answer that says no is handed back.
      if (res && (res.error === 'not started' || res.error === 'no answer')) {
        ctx.log.info(`[agent-rpc] a written turn got no answer yet (${res.error}); left in the pipe`);
        return;
      }
      flushPartial();
      sendOp(state, { op: 'unsent', text });
      ctx.log.info(`[agent-rpc] a written turn was not taken (${(res && res.error) || 'refused'}); handed back to the view`);
    });
  }
  state.send = send;

  // THE HELD QUEUE (#702). A prompt sent while a turn runs is kept here instead of in the runtime's own queue,
  // because a written one is the runtime's: it cannot be edited, not every runtime gives it back (#995, below), and it
  // starts by itself after a Stop. It goes out when the session is idle
  // again and no question is open — one at a time, each as a turn of its own, which is what the runtime's queue
  // did with it. A Stop pauses the queue (owner decision): the user stopped to look, so nothing starts by itself
  // until they send a held prompt or a new one. What the view draws comes from here, so a view that mounts later
  // or in another window shows the same queue.
  function heldView() {
    const row = (h) => ({ id: h.id, text: h.text, images: h.images ? h.images.length : 0 });
    return { items: state.held.map(row), steers: state.steers.map(row), paused: state.heldPaused, app: appWaitView() };
  }
  function tellHeld() {
    const view = heldView();
    state.appWaitTold = JSON.stringify(view.app);
    sendOp(state, { op: 'held', ...view });
  }
  //
  // Three guards beyond "idle, not paused, no question open":
  //   - one in flight at a time (`heldInFlight`): a runtime that acknowledges its turns turns busy only when
  //     the turn starts, and until then a second flush would send the next prompt into a running turn, which
  //     Pi refuses. Cleared by the next busy edge, or by the answer when it is a refusal.
  //   - not while the runtime still owes a turn the core wrote as keys (`owed`, a trigger or a launcher): that
  //     line runs first, and a flush on top would be counted against it.
  //   - a refusal puts the prompt back at the head, images and all, and PAUSES the queue, so send now appears
  //     instead of the rest sitting there with nothing to move them.
  function flushHeld() {
    if (state.exited || state.busy || state.heldPaused || state.heldInFlight || state.asks.size || !state.held.length || state.steersMoving) return;
    if (state.turnInFlight || state.maintenance || state.reloading || state.restoring || state.bootError) return;
    if (rpc.sendAcknowledged === false && state.owed > 0) return;
    const item = state.held.shift();
    state.heldInFlight = true;
    tellHeld();
    send({ text: item.text, mode: 'prompt', images: item.images || undefined, skill: item.skill }).then((res) => {
      if (state.exited || (res && res.success !== false)) return;
      // Not an answer that says no: the line is in the pipe and runs once it is read (see handBackIfRefused).
      if (res && (res.error === 'not started' || res.error === 'no answer')) return;
      state.heldInFlight = false;
      state.held.unshift(item);
      state.heldPaused = true;
      tellHeld();
      sendOp(state, { op: 'notice', level: 'error', text: 'The session did not take a queued prompt. It is back at the head of the queue, paused.' });
    });
  }

  // STEERS THAT WAIT (#995). A steer is written at once, but the runtime delivers it only at its next tool boundary, and
  // until then it can be taken back where the runtime can do that. Two shapes, because runtimes differ:
  //   - by id (`withdrawSteerCommand` + `steerWithdrawn`): the steer's id goes out on its line, the withdrawal names it.
  //     Its delivery is a `steer-settled` op or the `append` keyed by that id.
  //   - by clearing (`clearQueueCommand` + `clearedQueue`): the runtime gives up its whole queue, as texts only, so the
  //     others are sent again from the copies kept here. Its delivery is the `queue` op that no longer holds the text.
  const steerById = typeof rpc.withdrawSteerCommand === 'function' && typeof rpc.steerWithdrawn === 'function';
  const steerByClearing = !steerById && typeof rpc.clearQueueCommand === 'function' && typeof rpc.clearedQueue === 'function';
  let steerSending = null;        // the steer whose answer is awaited: the text its queue op adds is what it is held under
  let steerClearing = false;      // the clear is out: a shorter queue does not say yet what was delivered
  let queueBeforeClear = [];      // ...so what the queue held before its last change is kept: before the clear's own, that is
  let steersReplaced = false;     // the runtime moved to another conversation while the clear was out
  let steerJobs = Promise.resolve();

  // Off the list because the runtime delivered them.
  function steersDelivered(items) {
    if (!items.length) return;
    state.steers = state.steers.filter(s => !items.includes(s));
    state.steersGone = [...state.steersGone, ...items.map(s => s.id)].slice(-STEERS_GONE_CAP);
    tellHeld();
  }
  function steerTakenBack(item) {
    state.steers = state.steers.filter(s => s !== item);
    tellHeld();
  }
  // `reason` for the view's sentence: `withdrawn` (the confirmation came after the answer) or `replaced`.
  const handBackSteers = (items, reason) => sendOp(state, { op: 'held-back', reason, items: items.map(givenBack) });

  function settleSteer(id, withdrawn = false) {
    const item = state.steers.find(s => s.id === String(id));
    if (!item) return;
    if (!withdrawn) { steersDelivered([item]); return; }
    item.withdrawn = true;
    steerTakenBack(item);
    // Nobody waits for this answer any more, or nobody here asked: it was not delivered, so it is not lost either.
    if (!item.withdrawing) handBackSteers([item], 'withdrawn');
  }
  state.settleSteer = settleSteer;

  // The runtime moved to another conversation. One whose queue is the session's own left it behind there.
  function steersLeftBehind() {
    if (!steerByClearing) return;
    if (state.steersMoving) { steersReplaced = true; return; }
    state.queue = { steering: [], followUp: [] };
    const left = state.steers.splice(0);
    if (left.length) { tellHeld(); handBackSteers(left, 'replaced'); }
  }

  // Which of our steers a queue of the runtime's holds, item -> its place. Matched from the end, because a delivery takes
  // from the front: of two with the same words the later one is still there.
  function steersIn(texts) {
    const at = new Map();
    let end = texts.length;
    for (const s of state.steers.slice().reverse()) {
      const i = s.as === null || !end ? -1 : texts.lastIndexOf(s.as, end - 1);
      if (i >= 0) { at.set(s, i); end = i; }
    }
    return at;
  }
  const runGoesOn = () => state.busy || state.turnInFlight;
  // A steer that becomes a held prompt. After a Stop nothing starts by itself (#702), also when the pause was dropped
  // meanwhile because nothing was held; `appTurnsPaused` is the Stop the user has sent nothing after.
  function holdSteers(items) {
    if (items.length && !state.busy && state.appTurnsPaused) state.heldPaused = true;
    tellHeld();
    flushHeld();
  }
  function followSteerQueue(before) {
    if (steerClearing) queueBeforeClear = before;
    if (!steerByClearing || steerClearing) return;
    const now = state.queue.steering;
    if (steerSending && now.length > before.length) {
      steerSending.as = now[now.length - 1];
      if (!steerSending.listed) { steerSending.listed = true; state.steers.push(steerSending); tellHeld(); }
    }
    const held = steersIn(now);
    steersDelivered(state.steers.filter(s => s.as !== null && !held.has(s)));
  }

  // The work on a queue that can only be cleared, one job at a time. A job that did not get its turn in the time a request
  // may take is not run at all, so nothing goes out that its caller was told did not.
  function steerJob(job) {
    return new Promise((resolve) => {
      let late = false;
      const timer = setTimeout(() => { late = true; resolve({ success: false, error: 'no answer' }); }, responseMs);
      if (typeof timer.unref === 'function') timer.unref();
      steerJobs = steerJobs.then(() => { clearTimeout(timer); return late ? null : job(resolve); }).catch((err) => {
        ctx.log.warn(`[agent-rpc] a steer was not handled: ${err.message}`);
        resolve({ success: false, error: 'refused' });
      });
    });
  }
  async function writeSteer(item) {
    steerSending = item;
    try { return await send({ text: item.text, mode: item.mode || 'steer', images: item.images || undefined, skill: item.skill }); } finally { steerSending = null; }
  }

  // A steer from the composer into a running turn -> what `sendTurn` answers.
  async function sendSteer({ text, images, skill }) {
    const item = { id: crypto.randomUUID(), text, images: images || null, skill, at: Date.now(), as: null };
    const answer = (res) => (res && res.success !== false ? { ok: true } : { ok: false, error: (res && res.error) || 'The session refused the message.' });
    if (steerById) {
      state.steers.push(item);
      const res = await send({ text, mode: 'steer', images, skill, id: item.id });
      if (answer(res).ok) { tellHeld(); return { ok: true, steer: item.id }; }
      steerTakenBack(item);
      return answer(res);
    }
    return steerJob(async (resolve) => {
      // The run ended while this one waited behind a withdrawal: a prompt then, behind the steers that were put back.
      if (!runGoesOn() && !state.exited) {
        state.held.push(asHeld(item));
        holdSteers([item]);
        resolve({ ok: true, held: item.id });
        return;
      }
      const res = await writeSteer(item);
      // Taken once the runtime's queue named it, whatever came after: from there on it is delivered or given back.
      resolve(item.listed ? { ok: true, steer: item.id } : answer(res));
    }).then(res => (res.success === false ? answer(res) : res));
  }
  state.sendSteer = steerById || steerByClearing ? sendSteer : null;
  // A steer to an idle session: in a queue the core follows it would wait there for whatever turn comes next.
  state.steerIsPrompt = () => steerByClearing && !runGoesOn();

  // -> what `heldAction` answers, or null when the steer has become a held prompt meanwhile.
  async function withdrawSteer(item) {
    if (item.withdrawing) return { ok: false, error: 'That message is already being withdrawn.' };
    item.withdrawing = true;
    try { return await (steerById ? withdrawById(item) : withdrawByClearing(item)); } finally { item.withdrawing = false; }
  }
  state.withdrawSteer = withdrawSteer;

  async function withdrawById(item) {
    const res = await request((id) => rpc.withdrawSteerCommand(id, item.id));
    const said = res && res.success !== false ? rpc.steerWithdrawn(res) : null;
    // The exit handler has given it back, unless the runtime had already let it go.
    if (state.exited && !item.withdrawn) return { ok: false, error: 'This session is not running.' };
    if (item.withdrawn || said === true) { steerTakenBack(item); return { ok: true, ...givenBack(item) }; }
    if (said === false || !state.steers.includes(item)) {
      steersDelivered(state.steers.filter(s => s === item));
      return { ok: false, error: STEER_DELIVERED };
    }
    return { ok: false, error: STEER_UNCONFIRMED };
  }

  function withdrawByClearing(item) {
    return steerJob(async (resolve) => {
      if (state.exited) { resolve({ ok: false, error: 'This session is not running.' }); return; }
      if (!state.steers.includes(item)) { resolve(state.held.some(h => h.id === item.id) ? null : { ok: false, error: STEER_DELIVERED }); return; }
      // Clearing takes everything, and what is not ours could only be put back without its images.
      const foreign = state.queue.followUp.length + state.queue.steering.length - steersIn(state.queue.steering).size;
      if (foreign > 0) {
        resolve({ ok: false, error: 'The session also holds a message that was not sent as a steer from here, so this one cannot be withdrawn.' });
        return;
      }
      state.steersMoving = true;
      try { await clearFor(item, resolve); } finally { steerClearing = false; state.steersStuck = false; steersMoved(); }
    }).then(res => (res && res.success === false ? { ok: false, error: STEER_UNCONFIRMED } : res));
  }

  async function clearFor(item, resolve) {
    steerClearing = true;
    steersReplaced = false;
    queueBeforeClear = state.queue.steering;
    // The caller is answered in the time any request may take. The clear itself is waited for as long as the process
    // lives: carried out later, it empties the queue all the same, and the others have to go back.
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      state.steersStuck = true;
      sendOp(state, { op: 'notice', level: 'error', text: NOT_ANSWERING });
      resolve({ ok: false, error: STEER_UNCONFIRMED });
    }, responseMs);
    if (typeof timer.unref === 'function') timer.unref();
    const res = await request(rpc.clearQueueCommand, { timeoutMs: 0 });
    clearTimeout(timer);
    const cleared = res && res.success !== false ? rpc.clearedQueue(res) : null;
    const ours = cleared ? steersIn(cleared.steering) : new Map();
    // Gone although no change of the queue took them: the answer may be another conversation's, whose id is not known yet.
    const left = cleared ? [...steersIn(queueBeforeClear).keys()].filter(s => !ours.has(s)) : [];
    if (left.length && !steersReplaced && !state.exited) await followIdentity();
    steerClearing = false;
    // The exit handler has given back everything still listed.
    if (state.exited) { resolve({ ok: false, error: 'This session is not running.' }); return; }
    if (!cleared) {
      if (res && res.success === false) followSteerQueue(state.queue.steering);
      resolve({ ok: false, error: STEER_UNCONFIRMED });
      return;
    }
    const undelivered = steersReplaced ? left : [];
    const others = undelivered.filter(s => s !== item).reverse(); // `steersIn` names the newest first
    state.steers = state.steers.filter(s => !others.includes(s));
    if (others.length) handBackSteers(others, 'replaced');
    steersDelivered(state.steers.filter(s => !ours.has(s) && !undelivered.includes(s)));
    for (const s of state.steers) s.as = null;
    if (ours.has(item) || undelivered.includes(item)) {
      steerTakenBack(item);
      if (late) handBackSteers([item], 'withdrawn');
      else resolve({ ok: true, ...givenBack(item) });
    } else resolve({ ok: false, error: STEER_DELIVERED });
    // A message of someone else's that came in between the check and the clear goes back as the text it was.
    const places = new Set(ours.values());
    const extra = (text, mode) => ({ id: crypto.randomUUID(), text, images: null, at: Date.now(), as: null, listed: true, mode });
    state.steers.push(...cleared.steering.filter((_text, i) => !places.has(i)).map(t => extra(t, 'steer')), ...cleared.followUp.map(t => extra(t, 'follow_up')));
    await sendSteersAgain();
  }

  // The others go back in their order, as long as the run they were meant for goes on.
  async function sendSteersAgain() {
    for (const s of state.steers.slice()) {
      if (state.exited || !state.busy) return;
      const res = await writeSteer(s);
      if (s.as !== null || !res) continue;
      if (res.success !== false) { state.steers = state.steers.filter(x => x !== s); continue; } // taken without waiting in the queue we follow
      // No answer is no refusal: the line is in the pipe, and the queue that comes with it names it.
      if (res.error === 'no answer' || res.error === 'not started') s.as = s.text;
    }
  }
  // The end of a withdrawal. A steer the runtime does not hold again is a held prompt now, in front of the others.
  function steersMoved() {
    state.steersMoving = false;
    if (state.exited) return;
    const back = state.steers.filter(s => s.as === null);
    state.steers = state.steers.filter(s => s.as !== null);
    state.held.unshift(...back.map(asHeld));
    if (!state.busy && !state.held.length) state.heldPaused = false;
    holdSteers(back);
    deliverShellCarry();
  }

  state.heldView = heldView;
  state.tellHeld = tellHeld;
  state.flushHeld = flushHeld;

  // Stopping takes the process TREE on Windows. Pi runs its tools as children of its own, and a plain kill
  // of the node process leaves a running `bash` behind with nobody to answer it.
  //
  // A backend whose runtime still has something to write when it is told to stop — a transcript it flushes
  // on the way out — declares `gracefulStopMs`: the first stop closes stdin and waits that long for the
  // child to leave by itself, then takes the tree. A second stop while it waits (the quit path's deadline, a
  // user pressing Stop again) does not wait again. A backend that declares nothing is stopped at once, which
  // is what every stop did before.
  //
  // A child that DOES leave by itself during the wait may leave a tool it started still running. Off
  // Windows the process group it was started in is signalled after it went, so that tool goes with it. On
  // Windows the session's job does the same (`session-job.js`, #986); without the native module for it `taskkill /T`
  // walks the tree from a pid that no longer exists, and a tool the runtime orphaned on the way out stays.
  function kill() {
    if (state.exited) return;
    const graceMs = Number(rpc.gracefulStopMs) > 0 ? Number(rpc.gracefulStopMs) : 0;
    if (graceMs && !state.stopping) {
      state.stopping = true;
      try { child.stdin.end(); } catch { /* already closed */ }
      const timer = setTimeout(treeKill, graceMs);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        if (process.platform !== 'win32' && child.pid) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch { /* the group is already gone */ }
        }
      });
      if (job) job.endWithCli();
      return;
    }
    treeKill();
  }

  function treeKill() {
    if (state.exited) return;
    const pid = child.pid;
    if (job) {
      job.endNow();
    } else if (process.platform === 'win32' && pid) {
      const tk = execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      if (tk && tk.stdin) tk.stdin.end();
    } else {
      // The whole group it was started in (`detached` above), so a running tool goes with it.
      try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* already gone */ } }
    }
  }

  // Something to tell the user that is not a turn, said at the start. Kept as well: no view has attached yet, and the
  // attach's reset clears every notice it finds (#654) — so the attach hands them back to be drawn after the snapshot.
  function startNotice(level, text) {
    if (state.startNotices.length < START_NOTICES_CAP) state.startNotices.push({ level, text });
    sendOp(state, { op: 'notice', level, text });
  }

  // THE HANDSHAKE (#734, spec 49). A runtime that must be initialised before it takes anything declares
  // `bootstrap(link)`, a Promise. Until it settles every request of the core waits (`request`); the handshake's own go
  // through the link. It answers `{ sessionId, notices, context }`, each optional, or `{ error }`: a sentence for the user in the
  // backend's words. A throw is logged and worded here, because its text was not written for a reader (#444). A failure
  // ends the child through the ordinary `kill`, so the exit path runs as for any session. The bound is the one on a
  // runtime that is alive and silent, STARTUP_TIMEOUT_MS from the start.
  function startBootstrap() {
    let settle;
    state.boot = new Promise((resolve) => { settle = resolve; });
    const tooLong = `${state.label} did not finish starting.`;
    const timer = setTimeout(() => failBootstrap(tooLong), startupMs);
    if (typeof timer.unref === 'function') timer.unref();
    let over = false;
    // The gate stays up after a failure: no request or turn of the core reaches a runtime that was never initialised.
    state.endBootstrap = (ok) => {
      if (over) return false;
      over = true;
      clearTimeout(timer);
      if (ok) state.boot = null;
      settle(ok);
      return true;
    };
    function failBootstrap(text) {
      // A session being stopped, or already gone, says so itself.
      if (over) return;
      if (state.stopping || state.exited) { state.endBootstrap(false); return; }
      // Before the waiters run, so none of them takes the failure for a moment to send the next thing.
      state.bootError = text;
      state.endBootstrap(false);
      ctx.log.info(`[agent-rpc] the handshake failed ${Date.now() - state.startedAt} ms after the start; stopping the session`);
      flushPartial();
      startNotice('error', text);
      kill();
    }
    Promise.resolve().then(() => rpc.bootstrap(link)).then((res) => {
      if (over) return;
      const answer = res && typeof res === 'object' ? res : {};
      // A request of the handshake runs out at the same bound as the timer above, whichever fires first, and the half
      // would word it from the core's own "not started". The request says so itself: a timer can fire while the clock
      // still reads a millisecond short of the bound (#980).
      if (answer.error) { failBootstrap(state.ranToBound ? tooLong : String(answer.error)); return; }
      // The id first, so what was waiting runs under the session the runtime is on.
      adoptIdentity(answer.sessionId);
      if (answer.context) drawContext(answer.context);
      for (const n of Array.isArray(answer.notices) ? answer.notices : []) if (n && n.text) startNotice(n.level || 'info', n.text);
      state.endBootstrap(true);
      followStart();
    }).catch((err) => {
      ctx.log.warn(`[agent-rpc] the handshake threw: ${err && err.message}`);
      failBootstrap(`${state.label} could not be started.`);
    });
  }

  function followStart() {
    followIdentity();
    followStartMode(followContext());
    if (typeof rpc.contextCommand === 'function' && typeof rpc.serversCommand === 'function' && typeof rpc.serversSettled === 'function') {
      followContextSettled(contextSettleMs, CONTEXT_SETTLE_TRIES);
    }
  }
  if (typeof rpc.bootstrap === 'function') startBootstrap();
  else followStart();

  return {
    pid: child.pid,
    _agent: state,
    _isDisposed: false,
    write: writeKeys,
    kill,
    // The spawn path's "started a new one instead", "resumed on <model>" (#754).
    notice: startNotice,
    onData() { /* ops go out on `agent-event`, not as terminal bytes */ },
    onExit(handler) { if (typeof handler === 'function') exitHandlers.push(handler); },
    resize() {},
    pause() {},
    resume() {},
  };
}

/**
 * Does this session still owe a turn? `{ queued, turnStarted }` in the turn-hold's shape (#495), or null when
 * this module cannot tell — a session it is not running, or a runtime that acknowledges its turn lines and
 * reports its own queue through the row's backend instead.
 *
 * Asked for a runtime that answers no turn line (`sendAcknowledged: false`). Such a runtime ends one turn and
 * starts the next with nothing in between, and its transcript cannot be asked either: Claude Code keeps a
 * line queued with `priority: 'later'` in memory and writes its `enqueue` only as the turn before it ends
 * (measured) — after the "finished" this answer exists to hold. What it CAN count is what the core wrote.
 *
 * Prompts held here (#702) are owed turns too, for either kind of runtime: the idle edge that ends a turn is
 * the moment the next one is written, so a "finished" announced then would be wrong a moment later. A paused
 * queue owes nothing — it waits for the user.
 */
function turnQueueOf(sessionId, sinceMs = 0) {
  const state = stateFor(sessionId);
  if (!state) return null;
  const held = state.heldPaused ? 0 : state.held.length;
  if (state.rpc.sendAcknowledged !== false) {
    return held ? { queued: held, turnStarted: sinceMs > 0 && state.turnStartedAt > sinceMs } : null;
  }
  return { queued: state.owed + held, turnStarted: sinceMs > 0 && state.turnStartedAt > sinceMs };
}

// --- IPC ---

// What a view needs to draw a session it has just mounted: the conversation so far, the turn being
// streamed, whether it is working, what is queued, and any question still open. The transcript is the
// truth — there is no second log here to fall out of step.
//
// Where the conversation so far comes from is the backend's. A runtime that can be ASKED for it
// (`messagesCommand` + `entriesFromMessages`) answers from what it holds. One that cannot has its
// conversation read from its own transcript file instead (`entriesFromTranscript`, see below). One whose answer takes
// several requests declares `loadEntries(link, { cwd })`, a Promise of the entries (#734): those requests are not one
// moment either, so it is merged the way a file is.
async function attach(askedId) {
  // A window that is busy while a session starts asks under the launch id after the runtime has named the session (#734).
  const sessionId = currentIdOf(askedId);
  if (sessionId !== askedId) ctx.log.info(`[agent-rpc] attach: asked for ${askedId}, which is ${sessionId} now`);
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  // A view that attaches reports its composer afresh (#941): a draft a reloaded or crashed window left behind would
  // otherwise hold idle maintenance and the app's messages for good.
  state.draft = false;
  if (typeof state.tellAppWait === 'function') state.tellAppWait();
  // A handshake that failed has ended the session; a view mounting before the child is gone gets the reason.
  if (state.bootError) return { ok: false, error: state.bootError };
  if (typeof state.rpc.loadEntries === 'function') {
    if (state.boot && !(await state.boot)) return { ok: false, error: state.bootError || attachFailure('not running') };
    return attachFromRead(sessionId, state, () => state.rpc.loadEntries(state.link, { cwd: state.cwd }));
  }
  if (typeof state.rpc.messagesCommand !== 'function' || typeof state.rpc.entriesFromMessages !== 'function') {
    return attachFromTranscript(sessionId, state);
  }
  const res = await state.request(state.rpc.messagesCommand);
  if (!res || res.success === false) {
    // Logged with the time since the start, because the case this exists for (#647) was never measured:
    // the next one says whether the runtime was still starting, had stopped answering, or refused.
    const reason = (res && res.error) || 'refused';
    ctx.log.info(`[agent-rpc] attach ${sessionId} failed (${reason}) ${Date.now() - state.startedAt} ms after the start`);
    return { ok: false, error: attachFailure(reason, Date.now() - state.startedAt) };
  }
  const entries = stampRestorePoints(state.rpc, stampMaintenanceTurns(state, sessionId, state.rpc.entriesFromMessages(res, { cwd: state.cwd })));
  // The documents of the conversation so far, as `attachFromTranscript` notes its own (#755 verifier G1): a
  // resumed session's earlier reads are drawn as cards, and their open has to find them.
  state.documents.noteAll(entries);
  return {
    ok: true,
    seq: res._seq || 0,
    entries,
    partial: state.decoder.currentPartial(),
    busy: state.busy,
    queue: state.queue,
    held: state.heldView(),
    asks: [...state.asks.values()],
    tasks: state.tasks,
    context: state.context,
    suggestion: state.suggestion,
    mode: state.mode,
    canSwitchMode: canSwitchMode(state),
    canSwitchModel: canSwitchModel(state),
    notices: state.startNotices,
  };
}

// The conversation of a runtime that cannot be asked for it, read from the transcript the runtime writes.
// The backend reads its own file (`entriesFromTranscript({ sessionId, cwd, forkFrom })`, sync or a Promise):
// which file and what is in it are its format, and this process names none. `forkFrom` is the session a fork
// was started from, for a runtime that writes a fork's file only with its first turn.
//
// THE SEQUENCE CONTRACT. The view replays every op newer than the `seq` an attach answers and nothing older
// (see `sendOp`). A snapshot taken from a FILE is not taken at one moment the way a runtime's answer is: the
// runtime writes an entry to its file and to the pipe separately, so the file can be behind the ops already
// sent, or ahead of them. Both directions are answered, and both need the backend's `entryKey`:
//
//   - BEHIND. The number is taken AFTER the read, so everything sent before it is the snapshot's business,
//     and the entries sent recently that the file does not have yet are added from `recentAppends`. They go
//     at the end, in the order they were sent — the file's own order is not known for an entry it lacks.
//   - AHEAD. An entry the file already has may still be in the pipe; its op then arrives with a number past
//     the snapshot's and would be drawn a second time. So the snapshot answers the `keys` it holds, every
//     `append` op carries its `key`, and the view skips an op for an entry it already has.
//
// A backend without `entryKey` gets the snapshot alone: without a key there is no telling a repeat from a new
// entry. An entry the runtime sends but never writes to its file (a reply the CLI makes up itself) is added
// from `recentAppends` on every attach while it is among the last ones sent, and is gone after that.
//
// A `reset` while the file is being read replaces the conversation the read may describe, and its own op
// would be at or below the number taken after it — never replayed. The read is then done again, once; a
// session that keeps being replaced during two reads answers a refusal rather than a stale conversation.
//
// No startup wait: nothing is asked of the runtime, and a session that has not written its file yet has an
// empty conversation, which is the truth about it.
async function attachFromTranscript(sessionId, state) {
  const rpc = state.rpc;
  if (typeof rpc.entriesFromTranscript !== 'function') {
    return { ok: false, error: 'This session cannot load its conversation.' };
  }
  return attachFromRead(sessionId, state, () => rpc.entriesFromTranscript({ sessionId, cwd: state.cwd, forkFrom: state.forkFrom, forkAt: state.forkAt }));
}

// Both reads that are not one moment, the file and the pages: `read` answers the entries, sync or a Promise.
async function attachFromRead(sessionId, state, read) {
  const rpc = state.rpc;
  let entries;
  let settled = false;
  for (let attempt = 0; attempt < 2 && !settled; attempt++) {
    const resetsBefore = state.resets;
    try {
      entries = await read();
    } catch (err) {
      ctx.log.info(`[agent-rpc] attach ${sessionId}: the conversation was not read (${err.code || err.message})`);
      return { ok: false, error: 'The session could not load its conversation.' };
    }
    // A task notice read back names its output file; whether there is output to offer is decided here, the
    // files stat'ed in parallel rather than one after another on the main thread (#725). Inside the read, so a
    // reset while they are asked is caught by the same check as one during the read.
    entries = await Promise.all((Array.isArray(entries) ? entries : []).map(async (e) => {
      const split = splitTaskOutput(e);
      return split ? settleTaskOutput(state, split, await statSize(split.file)) : e;
    }));
    settled = state.resets === resetsBefore;
  }
  if (state.exited) return { ok: false, error: 'This session is not running.' };
  if (!settled) return { ok: false, error: 'The session changed while its conversation was loaded. Reopen the tab to see it.' };
  state.documents.noteAll(entries);
  const out = entries.slice();
  const seq = state.seq;
  // `keys` names only what came out of the FILE: an entry added from `recentAppends` was sent before the
  // number was taken, so its op is never replayed and there is nothing for the view to skip. A key the view
  // holds for nothing would only wait there to swallow a later entry of a runtime that reuses keys.
  const keys = [];
  if (typeof rpc.entryKey === 'function') {
    const seen = new Set();
    // A steer the file already has is delivered, whatever the pipe has said so far (#995).
    for (const e of out) { const k = rpc.entryKey(e); if (k) { seen.add(String(k)); keys.push(String(k)); state.settleSteer(k); } }
    for (const e of state.recentAppends) {
      const k = rpc.entryKey(e);
      if (k && !seen.has(String(k))) { out.push(e); seen.add(String(k)); }
    }
  }
  // Stamped over the merged list, so a question still only in `recentAppends` is seen by the look-ahead.
  const stamped = stampRestorePoints(rpc, stampMaintenanceTurns(state, sessionId, out));
  stamped.push(...carriedEntries(state));
  return {
    ok: true,
    seq,
    keys,
    entries: stamped,
    partial: state.decoder.currentPartial(),
    busy: state.busy,
    queue: state.queue,
    held: state.heldView(),
    asks: [...state.asks.values()],
    tasks: state.tasks,
    context: state.context,
    suggestion: state.suggestion,
    mode: state.mode,
    canSwitchMode: canSwitchMode(state),
    canSwitchModel: canSwitchModel(state),
    notices: state.startNotices,
  };
}

// The shell lines this process ran that no turn has carried yet (#786). They are in no transcript until the next
// turn takes them, so an attach in between would lose them from the view; drawn last, as the view drew them.
function carriedEntries(state) {
  if (!state.shellCarry.length || typeof state.rpc.shellLineResult !== 'function') return [];
  return state.shellCarry.map(line => ({
    type: 'local-command',
    _localCmd: { cmd: line.command, output: state.rpc.shellLineResult(line).output },
  }));
}

// What the view says when the conversation could not be loaded — one sentence per failure, because they want
// different things from the user: a session that is not running can be relaunched, one still starting after
// the startup bound is wedged, and one that stopped answering may recover on its own.
function attachFailure(reason, waitedMs) {
  switch (reason) {
    case 'not running': case 'exited': return 'This session is not running.';
    case 'not started': return `The session did not start answering within ${Math.max(1, Math.round(waitedMs / 60000))} minute${Math.round(waitedMs / 60000) > 1 ? 's' : ''}.`;
    case 'no answer': return 'The session did not answer.';
    default: return 'The session could not load its conversation.';
  }
}

const SEND_MODES = new Set(['prompt', 'steer', 'follow_up']);

// The images a turn carries (#662), checked against what the runtime declared it takes (`rpc.imageInput`:
// `{ types, maxBytes }`). The view checks the same declaration before it attaches anything; this is the
// check that holds whoever sends. Answers the images to send, or a sentence saying why not.
function imagesFor(rpc, raw) {
  if (raw == null) return { images: [] };
  if (!Array.isArray(raw)) return { error: 'The images could not be read.' };
  if (!raw.length) return { images: [] };
  const accepts = rpc.imageInput && typeof rpc.imageInput === 'object' ? rpc.imageInput : null;
  if (!accepts) return { error: 'This session does not take images.' };
  const types = new Set(Array.isArray(accepts.types) ? accepts.types : []);
  const images = [];
  for (const img of raw) {
    const mimeType = img && typeof img.mimeType === 'string' ? img.mimeType : '';
    const data = img && typeof img.data === 'string' ? img.data : '';
    if (!types.has(mimeType)) return { error: 'This session does not take that kind of image.' };
    if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { error: 'The images could not be read.' };
    // Counted on the ENCODED size, the stricter of the two readings: whether the API's limit counts the
    // file or its base64 text is not measured, and the stricter one cannot let through an image that the
    // API then refuses. The view counts the same way.
    if (data.length > Number(accepts.maxBytes || 0)) return { error: 'An image is too large for this session.' };
    images.push({ mimeType, data });
  }
  return { images };
}

// What of a maintenance turn is folded (spec 45): its prompt and the assistant's text, as the backend reads it
// (`assistantTextOf`). A backend that cannot read a reply's text has only its prompt folded.
function maintenanceEntry(rpc, entry) {
  if (!entry) return false;
  if (entry.prompt === true) return true;
  return replyText(rpc, entry);
}
// Whether the backend reads an entry as a question to the user (a question or a plan approval): the turn it is in is taken over.
function asksUser(rpc, entry) {
  if (typeof rpc.asksUserOf !== 'function') return false;
  try { return rpc.asksUserOf(entry) === true; } catch { return false; }
}
function replyText(rpc, entry) {
  if (typeof rpc.assistantTextOf !== 'function') return false;
  try { return typeof rpc.assistantTextOf(entry) === 'string'; } catch { return false; }
}

// Which prompt lines of a conversation read back were the app's own (spec 45, E7): by the key a backend has at send time,
// else by its exact words, each record claiming one line. Never a marker in the prompt.
function stampMaintenanceTurns(state, sessionId, entries) {
  let records = [];
  // Only a mark on a line: a failed read must not cost the conversation.
  try { records = typeof ctx.maintenanceTurnsOf === 'function' ? ctx.maintenanceTurnsOf(sessionId) : []; } catch (err) {
    ctx.log.warn(`[agent-rpc] maintenance turns were not read: ${err.message}`);
  }
  return stampWithRecords(state.rpc, entries, records);
}

// The records of what a session's own agent asked for (#963), and what a view is told of the line: `appTurnBy`.
const AGENT_KINDS = { 'agent-prompt': 'agent', 'agent-compact': 'agent-compact' };
const AGENT_RECORD_SLACK_MS = 10000; // the record is written right after the line

// The part of the above that needs no store: the records in, the stamped entries out.
function stampWithRecords(rpc, entries, records) {
  if (!records.length) return entries;
  // A message from the app (#941, kind `app`) marks its prompt line only: what the session answered is its own work.
  const appTexts = records.filter((r) => r.kind === 'app' && r.text).map((r) => r.text);
  // What the session's own agent asked for (#963): its follow-up prompt and the compaction before it. A `/compact` of the user's
  // reads the same, so a line written before the record is not claimed.
  const agents = records.filter((r) => AGENT_KINDS[r.kind] && r.text);
  const own = records.filter((r) => r.kind !== 'app' && !AGENT_KINDS[r.kind]);
  const byKey = new Set(own.filter((r) => r.key).map((r) => r.key));
  const byText = own.filter((r) => !r.key && r.text).map((r) => r.text);
  // The assistant text right after a maintenance prompt is its reply, folded with it; the first entry that is not ends the
  // turn, so a shell, task or interrupt turn that follows stays as it is (spec 45, "Known gaps").
  // A turn that asks the user something is taken over (#855): its prompt stays folded, its reply text is drawn.
  let inTurn = false;
  // Only the line right after the reply stretch counts: whatever else ends it (a task, shell or interrupt turn) is another turn's.
  const askedFrom = (i) => {
    let j = i + 1;
    while (j < entries.length && !asksUser(rpc, entries[j]) && (!entries[j] || (entries[j].prompt !== true && replyText(rpc, entries[j])))) j++;
    return j < entries.length && entries[j].prompt !== true && asksUser(rpc, entries[j]);
  };
  return entries.map((e, i) => {
    if (!e) return e;
    if (e.prompt !== true) {
      // Already un-folded by a question that took its turn over (the attach's copy of a live entry).
      if (e.maintenance === false) { inTurn = false; return e; }
      if (inTurn && replyText(rpc, e)) return { ...e, maintenance: true };
      inTurn = false;
      return e;
    }
    inTurn = false;
    const key = typeof rpc.entryKey === 'function' ? rpc.entryKey(e) : null;
    if (key && byKey.has(key)) { inTurn = !askedFrom(i); return { ...e, maintenance: true }; }
    const text = typeof rpc.promptTextOf === 'function' ? rpc.promptTextOf(e) : null;
    const app = text ? appTexts.indexOf(text) : -1;
    if (app >= 0) { appTexts.splice(app, 1); return { ...e, appTurn: true }; }
    const written = Date.parse(e.timestamp);
    const agent = text ? agents.findIndex((r) => r.text === text && !(written < r.at - AGENT_RECORD_SLACK_MS)) : -1;
    if (agent >= 0) { const [r] = agents.splice(agent, 1); return { ...e, appTurn: true, appTurnBy: AGENT_KINDS[r.kind] }; }
    const at = text ? byText.indexOf(text) : -1;
    if (at < 0) return e;
    byText.splice(at, 1);
    inTurn = !askedFrom(i);
    return { ...e, maintenance: true };
  });
}

// What the composer holds, on the edge (spec 45). With no view mounted nothing has said so, and nothing can be typed either.
function noteDraft(sessionId, hasDraft) {
  const state = stateFor(sessionId);
  if (!state) return;
  state.draft = hasDraft === true;
  // A message from the app held back by the draft goes now (#941).
  if (!state.draft && typeof state.deliverShellCarry === 'function') state.deliverShellCarry();
  if (typeof state.tellAppWait === 'function') state.tellAppWait();
}

async function sendTurn(sessionId, payload) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const text = String((payload && payload.text) || '');
  const checked = imagesFor(state.rpc, payload && payload.images);
  if (checked.error) return { ok: false, error: checked.error };
  const { images } = checked;
  if (!text.trim() && !images.length) return { ok: false, error: 'Nothing to send.' };
  let mode = SEND_MODES.has(payload && payload.mode) ? payload.mode : 'prompt';
  // Only a prompt waits while files are put back (#924): a shell line, which is never held, could write the same files.
  if (state.restoring && /^\s*!/.test(text)) return { ok: false, error: 'Files are being restored. Run the command when that is done.' };
  // A command the app answers itself (#719) goes nowhere near the runtime, busy or not. A shell line among them
  // (#786) is recorded as the composer's first, like every line sent from here, or the `shell` op refuses it.
  const own = (!images.length || state.rpc.commandsNow) && typeof state.rpc.appCommandOp === 'function' ? state.rpc.appCommandOp(text) : null;
  const isCommand = !!(own && (own.op || own.error || own.action));
  // A skill picked in the picker must still be enabled and still be named in the text. A typed reference (the backend
  // finds them, `typedSkills`) is a skill only when the session has one by that name: the first such name decides, and
  // a word that names none is ordinary text. A listing that fails sends typed text as text, since the runtime resolves
  // its own markers. Refused is only a typed name the session has switched off. The list is read fresh for this check.
  let skill;
  const chosen = payload?.skill;
  const typed = !chosen && !isCommand && typeof state.rpc.typedSkills === 'function' ? state.rpc.typedSkills(text) : [];
  if (chosen || typed.length) {
    const listed = await listSkills(sessionId, { fresh: true });
    if (chosen && !listed.ok) return { ok: false, error: listed.error };
    const rows = listed.ok ? listed.skills : [];
    const disabled = listed.ok ? (listed.disabled || []) : [];
    const name = chosen ? chosen.name : typed.find(n => rows.some(row => row.name === n) || disabled.includes(n));
    const matches = name ? rows.filter(row => row.name === name && (!chosen || row.filePath === chosen.path)) : [];
    if (matches.length > 1) return { ok: false, error: 'Several skills have that name. Choose one from the skill picker.' };
    const row = matches[0];
    const mentioned = (r) => (typeof state.rpc.mentionsSkill === 'function' ? state.rpc.mentionsSkill(text, r.invocation) : text.includes(r.invocation));
    if (chosen && (!row || !mentioned(row))) {
      return { ok: false, error: 'This skill is unavailable or its reference was edited. Choose an enabled skill from the picker.' };
    }
    if (!chosen && name && !row) return { ok: false, error: `The skill "${name}" is unavailable: this session has it switched off.` };
    if (row) skill = { name: row.name, path: row.filePath, invocation: row.invocation };
  }
  if (isCommand) {
    if (own.error) return { ok: false, error: own.error };
    if (images.length || skill) return { ok: false, error: 'A slash command cannot include an image or skill.' };
    if (['newSession', 'forkSession', 'apps', 'plugins', 'mention', 'rename', 'stopSession'].includes(own.action)) {
      if ((own.action === 'forkSession' || own.action === 'newSession') && (state.busy || state.turnInFlight)) {
        return { ok: false, error: 'Wait for the current turn to finish first.' };
      }
      return own.argument ? { ok: true, control: own.action, argument: own.argument } : { ok: true, control: own.action };
    }
    if (own.action === 'compact') {
      const result = await state.maintain({ action: 'compact', manual: true });
      if (!result.ok) return { ok: false, error: `Cannot compact this session now: ${result.reason}.` };
    }
    if (own.action === 'plan') {
      if (state.busy || state.turnInFlight) return { ok: false, error: 'Plan mode cannot be entered while a turn is running.' };
      const result = await setMode(sessionId, 'plan');
      if (!result.ok) return result;
      if (own.prompt) {
        const sent = await state.send({ text: own.prompt, mode: 'prompt' });
        return sent && sent.success !== false ? { ok: true, local: true }
          : { ok: false, error: sent?.error || 'The session did not take the plan request.' };
      }
    }
    if (own.op === 'model' && own.argument) {
      const result = await setModel(sessionId, own.argument);
      if (!result.ok) return result;
      state.answerInApp(text, { op: 'status' });
      return { ok: true };
    }
    if (own.op === 'shell') state.noteComposerLine(text);
    state.answerInApp(text, own.action ? { op: 'notice', level: 'info', text: own.action === 'plan' ? 'Plan mode enabled.' : 'Compaction started.' } : own);
    return { ok: true };
  }
  // A prompt while a turn runs is held (#702) — and so is one behind prompts already waiting, so they keep their
  // order. A queue paused by a Stop does not hold a new one: sending while idle means "now". A shell line is not
  // a turn and runs beside one, so it is never held; where no `!` line runs it is a prompt like any other.
  // The same for a prompt in the gap before a turn begins, and during maintenance: Pi refuses both (spec 45).
  const shellLine = /^\s*!/.test(text) && (typeof state.rpc.shellCommand === 'function' || typeof state.rpc.shellLineResult === 'function');
  // The turn a steer was meant for has just ended (#995).
  if (mode === 'steer' && !shellLine && state.steerIsPrompt()) mode = 'prompt';
  // The user sent something: a Stop's hold on the app's messages is over, and they go after this turn (#941).
  if (mode === 'prompt' && !shellLine) { state.appTurnsPaused = false; state.tellAppWait(); }
  if (!shellLine) state.userTurns += 1;
  if (mode === 'prompt' && !shellLine && (state.busy || state.turnInFlight || state.maintenance || state.reloading || state.restoring || state.steersMoving || (state.held.length && !state.heldPaused))) {
    const item = { id: crypto.randomUUID(), text, images: images.length ? images : null, skill, at: Date.now() };
    state.held.push(item);
    state.tellHeld();
    state.flushHeld();
    return { ok: true, held: item.id };
  }
  if (text.trim()) state.noteComposerLine(text);
  // A steer into a running turn, where the runtime can take one back until it is delivered (#995): `steer` is its id.
  if (mode === 'steer' && !shellLine && state.sendSteer && (state.busy || state.turnInFlight)) return state.sendSteer({ text, images: images.length ? images : undefined, skill });
  const res = await state.send({ text, mode, images: images.length ? images : undefined, skill });
  // A runtime's refusal is its own sentence about the request (Pi's "Agent is streaming…"), not a thrown
  // error that could carry a path, so it is passed on.
  return res && res.success !== false ? { ok: true } : { ok: false, error: (res && res.error) || 'The session refused the message.' };
}

// Stop. It ends the agent's turn — and, since #643, a shell line the user started, which is a SECOND
// thing to stop and not the same one: measured on Pi 0.85.1, a plain abort answers success while the
// command runs on to completion, because an abort is about the turn and a shell line is not one. So both
// go out when a shell line is running, that one first: it is the thing the user can see working.
//
// A stopped line keeps what it had already printed (measured), so what the user is left with is the
// output up to the moment they pressed Stop, marked as stopped. The backend words that.
//
// EACH IS SENT ONLY WHEN THERE IS SOMETHING FOR IT TO STOP. Both, when a shell line is running beside a
// turn — that is one press of Stop ending both, which is what Stop means — but a shell line running on
// its own does not get the turn aborted as well, and an idle session with a shell line does not report
// "The session did not stop" because the abort it did not need answered oddly.
async function abortTurn(sessionId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  // A line this process runs itself (#786) is stopped here, not through the runtime.
  const ownLines = [...state.shellRuns.values()];
  const stopsLine = state.localCommands.size > 0 && (typeof state.rpc.shellAbortCommand === 'function' || ownLines.length > 0);
  // A Stop pauses the held prompts (#702, owner decision): they stay, and wait for the user. Set BEFORE the
  // abort goes out — a runtime can settle the run before it answers the abort (Pi's does), and that idle edge
  // would otherwise send the first held prompt on the very Stop meant to hold it. Also while the queue is
  // still empty but a turn runs, so a prompt queued between the Stop and the turn's end waits too.
  state.stops += 1;
  const pausedBefore = state.heldPaused;
  const appPausedBefore = state.appTurnsPaused;
  if (state.held.length || state.busy) { state.heldPaused = true; state.tellHeld(); }
  // The app's messages wait as well, until the user sends something again (#941, E1).
  if (state.appTurns.length || state.busy) { state.appTurnsPaused = true; state.tellAppWait(); }
  const answers = [];
  if (stopsLine && ownLines.length) { for (const run of ownLines) run.stop(); answers.push({ success: true }); }
  else if (stopsLine) answers.push(await state.request(state.rpc.shellAbortCommand));
  if (state.busy || !stopsLine) answers.push(await state.request(state.rpc.abortCommand));
  const failed = answers.find(res => !res || res.success === false);
  if (failed && !pausedBefore) { state.heldPaused = false; state.tellHeld(); state.flushHeld(); }
  // A Stop that did not take holds no message of the app's either (#941).
  if (failed && !appPausedBefore) { state.appTurnsPaused = false; state.deliverShellCarry(); state.tellAppWait(); }
  return failed ? { ok: false, error: 'The session did not stop.' } : { ok: true };
}

// ONE shell line (#836): the Stop on a line's own entry, strip and Background row. A line this process runs
// is stopped on its own; a runtime's line (Pi) has one abort for "the shell line", which is the only way
// it can be ended, so that is what is asked. A turn running beside it is left alone, unlike `abortTurn`.
async function stopShellLine(sessionId, lineId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const run = state.shellRuns.get(lineId) || state.shellRuns.get(String(lineId));
  if (run) { run.stop(); return { ok: true }; }
  // Only while the clicked line itself still runs: a Stop on a line that has just ended must not abort another one.
  const stillRuns = state.localCommands.has(lineId) || state.localCommands.has(String(lineId));
  if (stillRuns && typeof state.rpc.shellAbortCommand === 'function') {
    const res = await state.request(state.rpc.shellAbortCommand);
    return !res || res.success === false ? { ok: false, error: 'The shell line did not stop.' } : { ok: true };
  }
  return { ok: false, error: 'That shell line has already ended.' };
}

// A held prompt or a waiting steer, as the input gets it back; and a steer as the prompt it becomes.
const givenBack = (item) => ({ text: item.text, images: item.images || [], ...(item.skill && { skill: item.skill }) });
const asHeld = ({ id, text, images, skill, at }) => ({ id, text, images, skill, at });

// A held prompt (#702): `withdraw` takes it out and hands its text and images back — for the view's edit, or
// just to drop it — and `send` puts it first and lets the queue run again, at once when the session is idle.
// `withdraw` also takes a steer the runtime has not delivered (#995); that one is the runtime's to answer, so for a steer
// this is a Promise.
function heldAction(sessionId, action, id) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const i = state.held.findIndex(h => h.id === String(id || ''));
  if (i < 0) {
    const steer = state.steers.find(s => s.id === String(id || ''));
    if (steer && action === 'withdraw') return state.withdrawSteer(steer).then(res => res || heldAction(currentIdOf(sessionId), action, id));
    if (steer) return { ok: false, error: 'Unknown action.' };
    return { ok: false, error: state.steersGone.includes(String(id || '')) ? STEER_DELIVERED : 'That prompt has already been sent.' };
  }
  if (action === 'withdraw') {
    const [item] = state.held.splice(i, 1);
    if (!state.held.length) state.heldPaused = false;
    state.tellHeld();
    // The last held prompt was what kept a finished shell line back (#788).
    state.deliverShellCarry();
    return { ok: true, ...givenBack(item) };
  }
  if (action === 'send') {
    if (state.steersStuck) return { ok: false, error: NOT_ANSWERING };
    const [item] = state.held.splice(i, 1);
    state.held.unshift(item);
    state.heldPaused = false;
    state.appTurnsPaused = false;
    state.tellHeld();
    state.flushHeld();
    return { ok: true };
  }
  return { ok: false, error: 'Unknown action.' };
}

// --- files back to before a turn (#924, spec 55) ---

// A half that can put files back declares how a prompt is named (`restorePointOf`), the request, its answer and what the
// transcript says around a prompt, all four or none. The prompts then carry `restorePoint`, and the view offers a button there.
function canRestoreFiles(rpc) {
  return typeof rpc.restorePointOf === 'function' && typeof rpc.restoreFilesCommand === 'function'
    && typeof rpc.restoreFilesResult === 'function' && typeof rpc.restoreContext === 'function';
}
function restorePointOf(rpc, entry) {
  // A turn the app sent while the session sat idle changes no file.
  if (!entry || entry.maintenance || !canRestoreFiles(rpc)) return null;
  return rpc.restorePointOf(entry) || null;
}
function withRestorePoint(rpc, op) {
  const point = restorePointOf(rpc, op.entry);
  return point ? { ...op, entry: { ...op.entry, restorePoint: point } } : op;
}
function stampRestorePoints(rpc, entries) {
  if (!Array.isArray(entries) || !canRestoreFiles(rpc)) return entries;
  return entries.map((e) => { const point = restorePointOf(rpc, e); return point ? { ...e, restorePoint: point } : e; });
}
// How long the CLI may take over putting files back. Long, because a request given up on is not taken back: it stays in the
// pipe and is carried out later.
const RESTORE_TIMEOUT_MS = 5 * 60 * 1000;
const RESTORE_LIST_TIMEOUT_MS = 60 * 1000;
// An answer that is no refusal: the request may have been carried out, or still be.
const RESTORE_UNANSWERED = new Set(['no answer', 'not started', 'not running', 'exited']);

// No turn runs, no question is open whose answer goes on with one, and no shell line. A background task does not count: it
// can run for days, so the question names it instead (`backgroundTasks`).
function filesAtRest(state) {
  return !state.exited && !state.stopping && !state.boot && !state.busy && !state.turnInFlight && !state.maintenance && !state.reloading
    && !state.asks.size && !state.shellRuns.size && !state.localCommands.size;
}
/** -> { ok, files, insertions, deletions, skipped } | { ok: false, error, unknown }. The paths stay in main. */
async function restoreFiles(sessionId, point, { dryRun = true } = {}) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running. Resume it first.' };
  if (!canRestoreFiles(state.rpc)) return { ok: false, error: 'This session cannot put files back.' };
  if (!filesAtRest(state)) return { ok: false, error: 'Wait for the current turn to finish before restoring files.' };
  const res = await state.request((rid) => state.rpc.restoreFilesCommand(rid, { point, dryRun }),
    { timeoutMs: dryRun ? RESTORE_LIST_TIMEOUT_MS : RESTORE_TIMEOUT_MS });
  const out = state.rpc.restoreFilesResult(res);
  if (!out.ok) ctx.log.info(`[agent-rpc] files not restored${dryRun ? ' (dry run)' : ''}: ${out.detail || 'refused'}`);
  return out.ok ? out : { ok: false, error: out.error, unknown: !res || (res.success === false && RESTORE_UNANSWERED.has(res.error)) };
}
// The user's prompts wait while files are put back, as during a reload, and go out on release.
function holdForRestore(sessionId) {
  const state = stateFor(sessionId);
  if (!state) return () => {};
  state.restoring = true;
  return () => {
    state.restoring = false;
    if (!state.exited) { state.flushHeld(); state.deliverShellCarry(); }
  };
}
/** What the transcript says around a prompt, with the session's folder: `{ found, forkAt, forkFrom, forkBlocked, edits, cwd }`. */
async function restoreContext(sessionId, point) {
  const state = stateFor(sessionId);
  if (!state || !canRestoreFiles(state.rpc)) return { found: false, forkAt: null, forkBlocked: null, edits: [], cwd: '' };
  try {
    return { ...(await state.rpc.restoreContext({ sessionId, cwd: state.cwd, forkFrom: state.forkFrom, point })), cwd: state.cwd };
  } catch (err) {
    ctx.log.info(`[agent-rpc] the transcript around a prompt was not read: ${err.code || err.message}`);
    return { found: false, forkAt: null, forkBlocked: null, edits: [], cwd: state.cwd };
  }
}

// --- the branch tree (#646) ---

// Move the session to another point in its tree. The runtime does the move; this process only asks, and
// hears back through a `navigated` op carrying the same token. Refused while a turn runs — the backend's
// command refuses it too, and saying so here spares a round trip that ends in the same sentence.
const TARGET_CAP = 256;
async function navigateBranch(sessionId, target, options) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (typeof state.rpc.navigateCommand !== 'function') return { ok: false, error: 'This session cannot switch branches.' };
  const id = String(target == null ? '' : target);
  if (!id || id.length > TARGET_CAP) return { ok: false, error: 'No point in the session was picked.' };
  if (state.busy) return { ok: false, error: 'Wait for the current turn to finish before switching branches.' };
  const summarize = !!(options && options.summarize === true);
  const token = crypto.randomUUID();
  if (state.navigations.size > 8) state.navigations.clear();   // a bound: each is answered within a turn
  state.navigations.add(token);
  // A summary is a model call and can take a while; the notice is the first frame of it.
  if (summarize) sendOp(state, { op: 'notice', level: 'info', text: 'Summarising the branch you are leaving…' });
  const res = await state.request((rid) => state.rpc.navigateCommand(rid, { target: id, summarize, token }));
  if (!res || res.success === false) {
    state.navigations.delete(token);
    return { ok: false, error: 'The session did not take the switch.' };
  }
  return { ok: true };
}

// --- the input's autocomplete (#643) ---

// What a `/` can complete to: the backend's own list, in the app's words (`{ name, description, kind,
// arguments }`). A backend that declares no such command answers an empty list, not an error.
async function listCommands(sessionId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (typeof state.rpc.commandsNow === 'function') return { ok: true, commands: state.rpc.commandsNow() };
  if (typeof state.rpc.commandsCommand !== 'function' || typeof state.rpc.commandsFromResponse !== 'function') return { ok: true, commands: [] };
  const res = await state.request(state.rpc.commandsCommand);
  if (!res || res.success === false) return { ok: false, error: 'The session did not answer.' };
  return { ok: true, commands: state.rpc.commandsFromResponse(res) };
}

// `fresh` asks the runtime to read its skills again rather than answer from a cache: the check before a send wants it,
// the picker and the sidebar do not.
async function listSkills(sessionId, { fresh = false } = {}) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, unavailable: true, error: 'This session is not running.' };
  if (typeof state.rpc.skillsCommand !== 'function' || typeof state.rpc.skillsFromResponse !== 'function') return { ok: false, unavailable: true, error: 'This session cannot list skills.' };
  const res = await state.request((id) => state.rpc.skillsCommand(id, { fresh }));
  const skills = state.rpc.skillsFromResponse(res);
  if (!skills) return { ok: false, error: 'The session did not list its skills.' };
  const disabled = typeof state.rpc.disabledSkillsFromResponse === 'function' ? state.rpc.disabledSkillsFromResponse(res) : [];
  return { ok: true, skills, disabled };
}

// What one command takes as an argument: `{ value, description }` rows. The backend's answer arrives beside
// the response to its request, and its decoder holds it under the token the request carried.
async function completeArguments(sessionId, command) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (typeof state.rpc.commandsNow === 'function' && String(command) === 'model') {
    const listed = await listModels(sessionId, { reuse: true });
    return listed.ok ? { ok: true, items: listed.models.map(m => ({ value: m.value, description: m.label })) } : listed;
  }
  if (typeof state.rpc.argumentsCommand !== 'function' || typeof state.decoder.takeCompletions !== 'function') return { ok: true, items: [] };
  const token = crypto.randomUUID();
  const res = await state.request((id) => state.rpc.argumentsCommand(id, { command: String(command || ''), token }));
  const items = state.decoder.takeCompletions(token);
  if (!res || res.success === false) return { ok: false, error: 'The session did not answer.' };
  return { ok: true, items: Array.isArray(items) ? items : [] };
}

// What an `@` can complete to: the files of the session's own project, never outside it (./path-completion.js).
async function completeSessionPaths(sessionId, prefix) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  let items = [];
  try { items = await completePaths(state.cwd, String(prefix == null ? '' : prefix)); } catch { items = []; }
  return { ok: true, items };
}

// What the user's answer to an approval is worth keeping (#731): the backend says (`approvalRecord`), and
// `app/approval-memory.js` keeps a session allow under this session's id and a project rule in the project's
// settings, where the next question finds it.
function rememberApproval(state, sessionId, asked, answer) {
  const rpc = state.rpc;
  if (typeof rpc.approvalRecord !== 'function' || !ctx.approvalMemory || !state.backendId) return;
  // An answer on a task's card is for that ask alone (spec 41 E20): it allows nothing later, here or in the project.
  if (!usesApprovalMemory(state)) return;
  let record = null;
  try { record = rpc.approvalRecord(asked, answer || {}); } catch (err) {
    ctx.log.warn(`[agent-rpc] the backend could not read an approval answer: ${err.message}`);
  }
  if (!record) return;
  if (record.session) ctx.approvalMemory.rememberSession(state.backendId, sessionId, record.session);
  if (record.project && rpc.approvalRulesOption) {
    ctx.approvalMemory.rememberProjectRule(state.backendId, state.cwd, rpc.approvalRulesOption, record.project);
  }
}

function answerAsk(sessionId, requestId, answer) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const id = String(requestId || '');
  if (!state.asks.has(id)) return { ok: false, notOpen: true, error: 'That question is no longer open.' };
  // The question itself goes to the backend with the answer: a runtime may want part of its own request
  // back (an approval that echoes the input it was asked about).
  const asked = state.asks.get(id);
  state.asks.delete(id);
  noteAskSettled(state, id);
  const ok = state.write(state.rpc.answerCommand(id, answer || { cancelled: true }, asked));
  if (ok) sendOp(state, { op: 'answered', id });
  if (ok) rememberApproval(state, sessionId, asked, answer);
  // The question ended the busy state (a session waiting on the user is not working); answering it inside
  // a run hands the session back to the agent, and nothing else would say so until the run settles. A
  // question asked outside a run (an extension's own command) leaves the session idle once answered.
  if (ok && !state.asks.size) state.report(state.busy ? 'busy' : 'idle');
  // A question answered while idle may have been all that held the queue back (#702).
  if (ok) { state.flushHeld(); state.deliverShellCarry(); }
  return ok ? { ok: true } : { ok: false, error: 'The session is not running.' };
}

// --- the permission mode (#696) ---

// Whether this session's mode can be switched from the view: the half declares the order, the request and the
// words. Pi has no such modes and declares none, so its view shows and changes nothing.
// A backend whose modes are the APP's (`modeLocal`, #731 — pi-native's gate) needs no request, and one may offer
// them only for some launches (`modesOffered(options)`: the gate switched off has nothing to switch).
function canSwitchMode(state) {
  const rpc = state.rpc;
  if (typeof rpc.modesOffered === 'function' && !rpc.modesOffered(state.appliedOptions || {})) return false;
  return Array.isArray(rpc.modeCycle) && rpc.modeCycle.length > 1 && typeof rpc.modeInfo === 'function'
    && (rpc.modeLocal === true || typeof rpc.setModeCommand === 'function');
}

// After a local switch, an open approval the new mode lets through is answered at once — the way Claude applies a
// mode switch to the running turn.
function settleOpenApprovals(state) {
  let answered = false;
  for (const [id, request] of [...state.asks]) {
    if (!request || request.kind !== 'approval' || !state.autoAnswer(request)) continue;
    state.asks.delete(id);
    noteAskSettled(state, id);
    sendOp(state, { op: 'answered', id });
    answered = true;
  }
  if (answered && !state.asks.size) state.report(state.busy ? 'busy' : 'idle');
}

// The next mode in the backend's order. A mode the runtime refuses — one this session cannot enter — is
// skipped and the one after it is tried, so what is available is the runtime's answer, not a guess here. A
// mode outside the order (or none heard yet) counts as its first. The change is the SESSION's: nothing is
// written to the backend's stored option, and the next launch starts where that option says.
async function cycleMode(sessionId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (!canSwitchMode(state)) return { ok: false, error: 'This session has no permission modes to switch.' };
  const cycle = state.rpc.modeCycle;
  // None heard yet counts as the first mode; a mode outside the order (one only a launch can set) goes to the
  // first mode next, as the TUI's cycle does.
  const current = (state.mode && state.mode.id) || cycle[0];
  const at = cycle.indexOf(current);
  const order = at < 0 ? cycle.slice() : cycle.slice(at + 1).concat(cycle.slice(0, at));
  if (state.rpc.modeLocal === true) {
    const mode = state.rpc.modeInfo(order[0]);
    state.mode = mode;
    sendOp(state, { op: 'mode', mode });
    settleOpenApprovals(state);
    return { ok: true, mode };
  }
  for (const next of order) {
    const res = await state.request((rid) => state.rpc.setModeCommand(rid, next));
    if (!res || res.success === false) {
      ctx.log.info(`[agent-rpc] permission mode ${next} refused: ${(res && res.error) || 'no answer'}`);
      continue;
    }
    // The runtime also announces the change on its stream; this makes the view right even if that line is late.
    const mode = state.rpc.modeInfo(next);
    state.mode = mode;
    sendOp(state, { op: 'mode', mode });
    return { ok: true, mode };
  }
  return { ok: false, error: 'No other permission mode is available in this session.' };
}

async function setMode(sessionId, next) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (!canSwitchMode(state) || !state.rpc.modeCycle.includes(next)) return { ok: false, error: 'This mode is unavailable in this session.' };
  if (state.mode && state.mode.id === next) return { ok: true, mode: state.mode };
  if (state.rpc.modeLocal === true) {
    state.mode = state.rpc.modeInfo(next);
    sendOp(state, { op: 'mode', mode: state.mode });
    settleOpenApprovals(state);
    return { ok: true, mode: state.mode };
  }
  const res = await state.request((id) => state.rpc.setModeCommand(id, next));
  if (!res || res.success === false) return { ok: false, error: (res && res.error) || 'The session refused this mode.' };
  state.mode = state.rpc.modeInfo(next);
  sendOp(state, { op: 'mode', mode: state.mode });
  return { ok: true, mode: state.mode };
}

// --- the model (#865) ---

// Whether the running session's model can be switched: the half declares the list, the switch, and a way to read
// the list. A backend that cannot switch declares none of them, and the view keeps the model as plain text.
function canSwitchModel(state) {
  const rpc = state.rpc;
  return typeof rpc.modelsCommand === 'function' && typeof rpc.modelsFromResponse === 'function'
    && typeof rpc.setModelCommand === 'function';
}

// What identifies the model a fill named, so a choice made in this session is remembered only while the runtime still
// reports the model it led to: a switch made another way (a `/model` typed in the composer) changes the fill's model,
// and the remembered choice then no longer says what is running.
const fillKey = (context) => (context ? String(context.modelId || context.model || '') : '');
const LISTING_TTL_MS = 5000;

// The sidebar's badge is read against the live window; it is redrawn when that window or its model moved.
function notifyWindowMoved() {
  if (ctx && typeof ctx.notifyProjectsChanged === 'function') { try { ctx.notifyProjectsChanged(); } catch { /* the window is going */ } }
}

// The models the running session offers, as its own runtime reports them: `{ value, label, description, current }`.
// The fill is asked first, so `current` is judged against the model the runtime runs on NOW. `reuse` answers from a
// listing a few seconds old (a pick follows its own open).
async function listModels(sessionId, { reuse = false } = {}) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (!canSwitchModel(state)) return { ok: false, error: 'This session cannot switch its model.' };
  if (reuse && state.modelListing && Date.now() - state.modelListing.at < LISTING_TTL_MS) return { ok: true, models: state.modelListing.models };
  if (typeof state.followContext === 'function') await state.followContext();
  if (state.modelValue != null && state.modelValueKey !== fillKey(state.context)) state.modelValue = null;
  const res = await state.request(state.rpc.modelsCommand);
  if (!res || res.success === false) return { ok: false, error: 'The session did not list its models.' };
  let models = [];
  try { models = state.rpc.modelsFromResponse(res, { context: state.context, chosen: state.modelValue }); } catch { models = []; }
  if (!models.length) return { ok: false, error: 'The session lists no models.' };
  state.modelListing = { at: Date.now(), models };
  const tuning = canTune(state) ? await readTuning(state) : null;
  return { ok: true, models, tuning };
}

// --- effort and fast mode (#872) ---

// Whether the running session's effort and fast mode can be read and set: the half declares the read, its answer and
// the write, all three or none. A backend that declares none offers neither row, and the picker shows models only.
// A runtime that announces them instead of being asked declares `tuningNow()` for the read (#909).
function canTune(state) {
  const rpc = state.rpc;
  return typeof rpc.setTuningCommand === 'function' && (typeof rpc.tuningNow === 'function'
    || (typeof rpc.tuningCommand === 'function' && typeof rpc.tuningFromResponse === 'function'));
}
// `{ effort, fast }` as the runtime reports them now, or null when it does not answer.
async function readTuning(state) {
  if (typeof state.rpc.tuningNow === 'function') return state.rpc.tuningNow() || null;
  const res = await state.request(state.rpc.tuningCommand);
  if (!res || res.success === false) return null;
  try { return state.rpc.tuningFromResponse(res) || null; } catch { return null; }
}
// Set the effort and/or fast mode of the running session. Only what the model in force offers is sent: an effort level
// its row lists, fast mode where its row says it takes it (switching fast mode OFF is always allowed). The answer is
// read back from the runtime, so the view draws what the session holds, not what was asked. Refused while an idle
// maintenance turn runs, as a model switch is.
async function setTuning(sessionId, patch) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (!canTune(state)) return { ok: false, error: 'This session cannot change its effort or fast mode.' };
  if (state.maintenance) return { ok: false, error: 'The session is busy with its own housekeeping; try again in a moment.' };
  const p = patch && typeof patch === 'object' ? patch : {};
  const send = {};
  const listed = await listModels(sessionId, { reuse: true });
  if (!listed.ok) return listed;
  const model = listed.models.find((m) => m.current) || null;
  if (p.effort != null) {
    const level = String(p.effort);
    const levels = model && Array.isArray(model.effortLevels) ? model.effortLevels : [];
    if (!levels.some((l) => l.value === level)) return { ok: false, error: 'The model in use does not offer that effort.' };
    send.effort = level;
  }
  if (typeof p.fast === 'boolean') {
    if (p.fast && !(model && model.fastMode)) return { ok: false, error: 'The model in use has no fast mode.' };
    send.fast = p.fast;
  }
  if (!Object.keys(send).length) return { ok: false, error: 'Nothing to change.' };
  const res = await state.request((rid) => state.rpc.setTuningCommand(rid, send));
  if (!res || res.success === false) {
    ctx.log.info(`[agent-rpc] tuning refused: ${(res && res.error) || 'no answer'}`);
    const error = res && typeof res.error === 'string' && res.error && !NO_ANSWER.has(res.error) ? res.error : 'The setting did not change.';
    return { ok: false, error };
  }
  const tuning = await readTuning(state);
  return { ok: true, tuning };
}

// A reason the core itself words for a request that got no real answer is not a sentence for the user.
const NO_ANSWER = new Set(['no answer', 'not started']);

// Switch the running session to one of the models it listed. Only a value the runtime has just listed is sent, so
// the view cannot name a model of its own making. The switch is the session's: nothing is written to a setting.
// What depends on the model is asked of the runtime again — the fill and the window, at once, and the mode comes
// with the runtime's own status line when the new model refuses the old one. Refused while an idle maintenance turn
// runs (it would change the model under a turn the user did not send); during the user's own turn it is allowed and
// applies to the next request.
async function setModel(sessionId, value) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (!canSwitchModel(state)) return { ok: false, error: 'This session cannot switch its model.' };
  if (state.maintenance) return { ok: false, error: 'The session is busy with its own housekeeping; try again in a moment.' };
  const chosen = String(value == null ? '' : value);
  const listed = await listModels(sessionId, { reuse: true });
  if (!listed.ok) return listed;
  if (!listed.models.some(m => m.value === chosen)) return { ok: false, error: 'That model is not offered by this session.' };
  const res = await state.request((rid) => state.rpc.setModelCommand(rid, chosen));
  if (!res || res.success === false) {
    ctx.log.info(`[agent-rpc] model ${chosen} refused: ${(res && res.error) || 'no answer'}`);
    const error = res && typeof res.error === 'string' && res.error && !NO_ANSWER.has(res.error) ? res.error : 'The model did not change.';
    return { ok: false, error };
  }
  state.modelListing = null;
  // A runtime whose fill answer names no model learns the new one from the switch's own answer.
  if (typeof state.rpc.modelFromSwitch === 'function') {
    let name = null;
    try { name = state.rpc.modelFromSwitch(res); } catch { name = null; }
    if (name) state.stateModel = name;
  }
  let context = typeof state.followContext === 'function' ? await state.followContext() : null;
  if (!context && state.stateModel) {
    // The runtime had no fill to give (Pi right after a compaction): the figures of the old model are dropped
    // rather than kept beside the new name. What was counted over the whole session
    // (a `usage` group the backend marks `session`, #921) is about no model and stays.
    const usage = state.context && Array.isArray(state.context.usage) ? state.context.usage.filter((g) => g && g.session === true) : [];
    context = { model: state.stateModel, ...(usage.length ? { usage } : {}) };
    state.context = context;
    sendOp(state, { op: 'context', context });
    notifyWindowMoved();   // the live window is gone with the figures
  }
  state.modelValue = chosen;
  state.modelValueKey = fillKey(state.context);
  return { ok: true, context: context || state.context || null, mode: state.mode || null };
}

// The window the runtime of a RUNNING session reported for the model it is on now, `{ windowTokens, model }`, or null
// (not running, or no fill yet). The health badge and the Flow tab's window hint read it before the stored row, which
// knows only how the session started (#865).
function liveWindowOf(sessionId) {
  const state = stateFor(sessionId);
  const c = state && state.context;
  if (!c || !Number.isFinite(c.window) || !(c.window > 0)) return null;
  return { windowTokens: c.window, model: c.modelId || null, ...(c.compactAtTokens > 0 ? { compactAtTokens: c.compactAtTokens } : {}) };
}

// The fill the session line and the sidebar draw for a RUNNING session (#963), `at` when it was read; null where they fall back to
// the stored figures (`sidebarContextFigures` in the renderer has the same rule: no percent, no live figure).
function liveContextOf(sessionId) {
  const state = stateFor(sessionId);
  const c = state && state.context;
  if (!c || !Number.isFinite(c.percent)) return null;
  const known = (n) => (Number.isFinite(n) && n > 0 ? n : null);
  const usedTokens = known(c.tokens);
  return {
    // A nought with no tokens behind it is a figure nobody measured.
    usedTokens, windowTokens: known(c.window), percent: usedTokens ? c.percent : known(c.percent),
    compactAtTokens: known(c.compactAtTokens), compacted: state.contextStale, at: state.contextAt || null,
  };
}

// Whether a session works now, the questions that wait for the user (the oldest first), the entries of its turn so far, the newest last, and
// the last text it wrote in it: for a page that shows no conversation (#964). The backend reads the entries; null for a session that is not running.
function activityOf(sessionId) {
  const state = stateFor(sessionId);
  if (!state) return null;
  const from = state.recentAppends.findLastIndex((e) => e && e.prompt === true) + 1;
  const entries = state.recentAppends.slice(from);
  let said = '';
  for (let i = entries.length - 1; i >= 0 && !said && typeof state.rpc.assistantTextOf === 'function'; i--) {
    try { said = state.rpc.assistantTextOf(entries[i]) || ''; } catch { /* an entry it cannot read says nothing */ }
  }
  return { busy: !!state.busy, asks: [...state.asks.values()], entries, said };
}

// --- background tasks (#691) ---

// Stop one background task and leave the turn and the other tasks alone. A backend that cannot stop a single
// task declares no `stopTaskCommand`, and the view offers no Stop for it.
async function stopTask(sessionId, taskId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (typeof state.rpc.stopTaskCommand !== 'function') return { ok: false, error: 'This session cannot stop a single task.' };
  const id = String(taskId || '');
  if (!id) return { ok: false, error: 'No task was named.' };
  const res = await state.request((rid) => state.rpc.stopTaskCommand(rid, id));
  return res && res.success !== false ? { ok: true } : { ok: false, error: 'The task did not stop.' };
}

// How much of a task's output the view is handed: the END of it, which is what a running command is judged by.
const TASK_OUTPUT_TAIL = 64 * 1024;

// A task notice whose backend named its output file (`_task.outputFile`, #725): the entry without the path, and
// the path if it is one this process will read — absolute and ending `.output`, the only shape a runtime has
// named. The path can come from a transcript on disk now, not only from the runtime's own stream, so its
// shape is checked rather than trusted — and a network path is refused outright: a stat of `\\host\share\…`
// reaches out to that host (and hands it a Windows login) before it answers. Null for any other entry.
function splitTaskOutput(entry) {
  if (!entry || entry.type !== 'task-notice' || !entry._task || !('outputFile' in entry._task)) return null;
  const { outputFile, ...task } = entry._task;
  const local = typeof outputFile === 'string' && path.isAbsolute(outputFile) && !/^[\\/]{2}/.test(outputFile);
  const file = local && outputFile.endsWith('.output') ? outputFile : null;
  return { entry: { ...entry, _task: task }, file };
}

// The view offers Output only where there is some: a file that exists and is not empty. That is decided when the
// card is drawn; a file removed afterwards is answered by `taskOutput` in the card.
function settleTaskOutput(state, split, size) {
  const id = String(split.entry._task.id || '');
  const hasOutput = !!id && !!split.file && size > 0;
  if (hasOutput) state.taskFiles.set(id, split.file);
  split.entry._task.hasOutput = hasOutput;
  return split.entry;
}

// One stat for a live notice, so its op stays in order with the ones after it; an attach stats in parallel.
function statSizeSync(file) {
  if (!file) return 0;
  try { return fs.statSync(file).size; } catch { return 0; }
}
async function statSize(file) {
  if (!file) return 0;
  try { return (await fs.promises.stat(file)).size; } catch { return 0; }
}

// A task's output, read from the file its runtime named for THAT task — in a notice drawn in this process, read
// back from the transcript by an attach (#725), or heard on the stream while the task runs. The renderer names a
// task, never a path, so this reads no file the runtime did not point at. The path itself is not handed back:
// it sits under the user's temporary directory, and the view only needs the text.
async function taskOutput(sessionId, taskId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const id = String(taskId || '');
  const file = state.taskFiles.get(id)
    || (typeof state.decoder.taskOutputFile === 'function' ? state.decoder.taskOutputFile(id) : null);
  if (!file || !path.isAbsolute(file)) return { ok: false, error: 'This task has no output to show.' };
  let handle = null;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - TASK_OUTPUT_TAIL);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    return { ok: true, text: buf.toString('utf8'), truncated: start > 0 };
  } catch (err) {
    ctx.log.info(`[agent-rpc] task output not readable: ${err.code || err.message}`);
    return { ok: false, error: err && err.code === 'ENOENT' ? 'The output file is gone.' : 'The output could not be read.' };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// --- the session's MCP servers (#719, #728) ---

// Where the servers come from: a request (`serversCommand`) or, for a backend that already holds the answer (Codex: the
// thread's startup notifications; asking it would read the configuration and start a copy of each server), `serversNow()`
// on its instance, which is read first and makes no request. Either one, beside `serverList`.
const hasServerSource = (rpc) => typeof rpc.serversNow === 'function' || typeof rpc.serversCommand === 'function';

// The backend's rows for the servers, or null when the runtime gave no list.
async function readServers(state) {
  const res = typeof state.rpc.serversNow === 'function' ? state.rpc.serversNow() : await state.request(state.rpc.serversCommand);
  try { return state.rpc.serverList(res); } catch { return null; }
}

async function listServers(sessionId) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  if (!hasServerSource(state.rpc) || typeof state.rpc.serverList !== 'function') {
    return { ok: false, error: 'This session cannot list its servers.' };
  }
  const list = await readServers(state);
  if (!list) return { ok: false, error: 'The session did not list its MCP servers.' };
  return { ok: true, list: withReloadFlag(sessionId, list) };
}

// Whether the dialog offers "Reload servers": the backend's declared answer, read in main (spec 50).
function withReloadFlag(sessionId, list) {
  let canReload = false;
  try { canReload = !!ctx && typeof ctx.canReloadMcp === 'function' && ctx.canReloadMcp(sessionId) === true; } catch { canReload = false; }
  return { ...list, canReload };
}

// The dialog's "Reload servers": the core's reload module decides when and what (it holds a reload for a session that is
// busy when the backend says so); this module cannot require it, main hands the entry point in through ctx.
async function requestManualReload(sessionId) {
  if (ctx && typeof ctx.requestMcpReload === 'function') return ctx.requestMcpReload(sessionId, { reason: 'manual' });
  return reloadMcp(sessionId);
}

// A reconnect waits for the server to come up, and a slow one takes longer than an ordinary request is given.
const SERVER_ACTION_TIMEOUT_MS = 60000;

// One action on one server, in the backend's own vocabulary (`actions` on its rows). The backend builds the
// request and words the answer; an action it does not know builds nothing and is refused here. What the answer
// says goes back as it is, including a sign-in page to open — the view opens it, as it opens any link.
async function serverAction(sessionId, name, action, extra) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const rpc = state.rpc;
  if (typeof rpc.serverActionCommand !== 'function' || typeof rpc.serverActionResult !== 'function') {
    return { ok: false, error: 'This session cannot manage its servers.' };
  }
  const server = typeof name === 'string' ? name : '';
  const what = typeof action === 'string' ? action : '';
  if (!server || !what) return { ok: false, error: 'No server or action was named.' };
  const opts = extra && typeof extra === 'object' ? extra : {};
  let line = null;
  try { line = rpc.serverActionCommand('probe', server, what, opts); } catch { line = null; }
  if (!line) return { ok: false, error: 'This session cannot do that to a server.' };
  const res = await state.request((rid) => rpc.serverActionCommand(rid, server, what, opts), { timeoutMs: SERVER_ACTION_TIMEOUT_MS });
  ctx.log.info(`[agent-rpc] server ${what} on a session's MCP server: ${res && res.success !== false ? 'done' : 'refused'}`);
  let out;
  try { out = rpc.serverActionResult(res); } catch { out = null; }
  return out && typeof out === 'object' ? out : { ok: false, error: 'The session did not answer.' };
}

// A reload of the session's MCP servers (spec 50). The backend builds the line and words the answer, the core only
// asks. `plan` is `{ rows, previous, manual }` from the core's reload module (`src/app/mcp-reload.js`; `rows: null` is a reload
// of the backend's own configuration, for a backend answering `auto: 'notice'`); it never comes from the renderer, so the IPC
// below passes none. Nothing of a row is logged.
async function reloadMcp(sessionId, plan) {
  const state = stateFor(sessionId);
  if (!state) return { ok: false, error: 'This session is not running.' };
  const rpc = state.rpc;
  if (typeof rpc.mcpReloadCommand !== 'function' || typeof rpc.mcpReloadResult !== 'function') {
    return { ok: false, error: 'This session cannot reload its servers.' };
  }
  const given = plan && typeof plan === 'object' ? plan : {};
  const args = { rows: Array.isArray(given.rows) ? given.rows : null, previous: Array.isArray(given.previous) ? given.previous : null, manual: given.manual === true };
  let line = null;
  try { line = rpc.mcpReloadCommand('probe', args); } catch { line = null; }
  if (!line) return { ok: false, error: 'This session cannot reload its servers.' };
  if (state.reloading) return { ok: false, error: 'The session is already reloading its servers.' };
  let res;
  // Prompts wait while the runtime restarts servers; they go out when the answer is in, whatever it says.
  state.reloading = true;
  try {
    res = await state.request((rid) => rpc.mcpReloadCommand(rid, args), { timeoutMs: SERVER_ACTION_TIMEOUT_MS });
  } catch (err) {
    // The raw message could name a row; it stays out of the answer and the log keeps it at debug only.
    ctx.log.debug(`[agent-rpc] MCP reload request failed: ${err && err.message}`);
    return { ok: false, error: 'The session did not answer.' };
  } finally {
    state.reloading = false;
    if (!state.exited) { state.flushHeld(); state.deliverShellCarry(); }
  }
  ctx.log.info(`[agent-rpc] MCP reload on a session: ${res && res.success !== false ? 'done' : 'refused'}`);
  let out;
  try { out = rpc.mcpReloadResult(res); } catch { out = null; }
  return out && typeof out === 'object' ? out : { ok: false, error: 'The session did not answer.' };
}

// The document paths a running session's backend reported, for `app/documents.js` (#755); null when it is not running.
function documentRegistryOf(sessionId) {
  const state = stateFor(sessionId);
  return state ? state.documents : null;
}

/** @param {Electron.IpcMain} ipc */
function registerIpc(ipc) {
  ipc.handle('agent-servers', (_event, sessionId) => listServers(sessionId));
  ipc.handle('agent-server-action', (_event, sessionId, name, action, extra) => serverAction(sessionId, name, action, extra));
  ipc.handle('agent-reload-mcp', (_event, sessionId) => requestManualReload(sessionId));
  ipc.handle('agent-stop-task', (_event, sessionId, taskId) => stopTask(sessionId, taskId));
  ipc.handle('agent-cycle-mode', (_event, sessionId) => cycleMode(sessionId));
  ipc.handle('agent-models', (_event, sessionId) => listModels(sessionId));
  ipc.handle('agent-set-model', (_event, sessionId, value) => setModel(sessionId, value));
  ipc.handle('agent-set-tuning', (_event, sessionId, patch) => setTuning(sessionId, patch));
  ipc.handle('agent-task-output', (_event, sessionId, taskId) => taskOutput(sessionId, taskId));
  ipc.handle('agent-attach', (_event, sessionId) => attach(sessionId));
  ipc.handle('agent-send', (_event, sessionId, payload) => sendTurn(sessionId, payload));
  ipc.handle('agent-draft', (_event, sessionId, hasDraft) => noteDraft(sessionId, hasDraft));
  ipc.handle('agent-abort', (_event, sessionId) => abortTurn(sessionId));
  ipc.handle('agent-stop-shell-line', (_event, sessionId, lineId) => stopShellLine(sessionId, lineId));
  ipc.handle('agent-held', (_event, sessionId, action, id) => heldAction(sessionId, action, id));
  ipc.handle('agent-answer', (_event, sessionId, requestId, answer) => answerAsk(sessionId, requestId, answer));
  ipc.handle('agent-commands', (_event, sessionId) => listCommands(sessionId));
  ipc.handle('agent-arguments', (_event, sessionId, command) => completeArguments(sessionId, command));
  ipc.handle('agent-paths', (_event, sessionId, prefix) => completeSessionPaths(sessionId, prefix));
  ipc.handle('agent-navigate', (_event, sessionId, target, options) => navigateBranch(sessionId, target, options));
}

module.exports = {
  init, registerIpc, start,
  // A core caller following a session without a view (the review runner, spec 39).
  observe,
  activityOf,
  // The turn-hold's question about a session this module drives (main.js wires it in front of the descriptor).
  turnQueueOf,
  // The registry `app/documents.js` asks (#755).
  documentRegistryOf,
  // What the idle scheduler asks and does (spec 45).
  maintain: (sessionId, request) => {
    const state = stateFor(sessionId);
    return state ? state.maintain(request) : Promise.resolve({ ok: false, reason: 'not running' });
  },
  maintenanceOpen: (sessionId) => {
    const state = stateFor(sessionId);
    return Boolean(state) && state.maintenanceOpen();
  },
  // A message from the app to a running session (#941): sent as a turn of its own once the session is free, its prompt
  // marked as the app's live and, through the record `ctx.recordAppTurn` keeps (the maintenance turns' table, kind `app`),
  // on read-back. `wanted()`, asked again right before the send, drops one its sender no longer needs.
  queueAppTurn: (sessionId, { text, wanted } = {}) => {
    const state = stateFor(sessionId);
    if (!state || state.exited) return { ok: false, error: 'This session is not running.' };
    const line = typeof text === 'string' ? text : '';
    if (!line.trim()) return { ok: false, error: 'Nothing to send.' };
    state.queueAppTurn(line, typeof wanted === 'function' ? wanted : null);
    return { ok: true };
  },
  // What `app/file-restore.js` asks (#924). A session that is not running holds nothing up.
  restoreFiles, restoreContext, holdForRestore,
  // Would ending this session now cut something off (#975)? A turn, one about to begin, files being put back, an open question, an agent beside it. A
  // background shell is not counted: a dev server would answer yes for days.
  atWork: (sessionId) => {
    const state = stateFor(sessionId);
    return !!state && !state.exited && !!(state.busy || state.turnInFlight || state.heldInFlight || state.restoring || state.asks.size || state.liveSubagents.size || (state.held.length && !state.heldPaused));
  },
  backgroundTasks: (sessionId) => { const state = stateFor(sessionId); return state && Array.isArray(state.tasks) ? state.tasks.length : 0; },
  filesAtRest: (sessionId) => { const state = stateFor(sessionId); return !state || filesAtRest(state); },
  cwdOf: (sessionId) => { const state = stateFor(sessionId); return state ? state.cwd : ''; },
  // The sender of a waiting message knows its `wanted()` may have changed (#944): the hint in the view goes with it.
  recheckAppTurns: (sessionId) => {
    const state = stateFor(sessionId);
    if (state && !state.exited) state.tellAppWait();
  },
  // For the tests, which drive a fake child through the same functions the IPC calls.
  attach, sendTurn, noteDraft, abortTurn, stopShellLine, answerAsk, listCommands, listSkills, completeArguments, completeSessionPaths, navigateBranch,
  stopTask, taskOutput, cycleMode, setMode, listModels, setModel, setTuning, liveWindowOf, liveContextOf, heldAction, listServers, serverAction, reloadMcp,
  PARTIAL_INTERVAL_MS, RESPONSE_TIMEOUT_MS, STARTUP_TIMEOUT_MS,
  // What of a maintenance turn is folded, live and read back (spec 45), pure.
  maintenanceEntry, stampWithRecords,
};
