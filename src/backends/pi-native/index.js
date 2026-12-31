// backends/pi-native/index.js — Pi driven through its RPC mode instead of through a terminal (#568).
//
// The terminal-driven backend in `../pi/` starts Pi's TUI in a PTY and reads the transcript it leaves on
// disk. This one starts `pi --mode rpc`: one JSON command per line in, responses and events out. There is no
// terminal — the app draws the conversation itself from the events (`src/renderer/session/conversation-view.js`)
// and sends turns through the same pipe. Whoever wants Pi's own TUI keeps the other backend; the two never
// share a surface, so an unfinished view here takes nothing away from anyone.
//
// SAME BINARY, SAME STORE. Everything that is a property of Pi rather than of how it is driven is the other
// backend's answer, forwarded rather than copied: its store, its parser, its trust file, its model list, its
// skills. That is the Axis-A template argument (`profileToDescriptor`), made by hand here because this is not
// a template — it changes HOW the binary is driven, which no template can.
//
// THE ROWS STAY PI'S. Two backends reading one store cannot both own a row, and the scan reconciles per
// backend, so this one declares no discovery and no parser and is never in the scan roster. A session it
// drove is marked in its own transcript (`./runtime-extension.js`), Pi's parser records that as the row's
// `transport`, and `backends.openerFor(row)` hands such a row to this backend when it is opened. Switched
// off, it hands the row back to the terminal backend: the transcript is Pi's either way.
//
// E1 of the plan: this uses the INSTALLED `pi`, not a bundled copy. Bundling is its own decision (129 MB
// unpacked, ESM, a separate process out of the asar) and waits for a reason to patch Pi.
'use strict';

const pi = require('../pi');
const appToolTexts = require('../app-tool-texts');
// #940: what a calling session may pick for a review or task on this backend; Pi's effort is its thinking level.
const CALLER_CHOICES = appToolTexts.callerChoiceFields({ effortOption: 'thinking', effortWord: 'Thinking', modelNote: 'where Pi lists its models, as provider/id, the form that list uses, and a stored Provider still applies beside it' });
const cacheWarming = require('../pi/cache-warming');
const piTrust = require('../pi/trust');
const { piExecCommand } = require('../pi/exec-command');
const protocol = require('./rpc-protocol');
const runtimeExtension = require('./runtime-extension');
const approvals = require('./approvals');

// The options that mean something without a terminal. Left out, each for a reason a user could ask about:
//   `models`   — the Ctrl+P cycle list is a TUI key binding; nothing here presses it.
//   `useTheme` — Pi's theme colours its TUI; this backend draws with the app's own styles.
const TUI_ONLY = new Set(['models', 'useTheme']);
// …and one that is left out for a reason of its own (#655, #653 E13): `approval`, "Project trust for this
// run". This backend starts only in a project Pi trusts (`trustBeforeStart` below), so the SAVED answer is the
// only one that counts: a per-run "trust this run" would start where nothing was trusted, and "do not trust
// this run" would start with the project half left out — the reduced start the gate exists to refuse. A value
// stored before this is ignored and never reaches the argv. The terminal Pi backend keeps the option; Pi
// asks its own question there.
const SAVED_TRUST_ONLY = new Set(['approval']);
const notOffered = (id) => TUI_ONLY.has(id) || SAVED_TRUST_ONLY.has(id);
const configFields = [
  ...pi.configFields.filter(f => !notOffered(f.id)),
  // Step C of #568. Pi asks nothing before a tool runs; this backend's own extension does, because a
  // conversation drawn by the app looks supervised, and one that only LOOKS supervised is the worse
  // failure. Applied through the runtime extension (`./runtime-extension.js` reads the option), so the
  // core names neither the key nor the backend.
  { id: 'approvalGate', label: 'Ask before commands, file changes and MCP tools', type: 'toggle', default: true,
    appliesAt: 'spawn', appliedBy: 'buildRuntimeExtension',
    description: 'Asks before every command, file change, subagent run and MCP tool call; a convenience, not a security boundary.',
    more: 'Each one waits for your answer: allow once, allow for the rest of this session, always allow in this project, or refuse. '
      + 'The check runs inside the agent\'s own process, and a Pi started outside Switchboard asks nothing.' },
  // #731: the rules "Always allow in this project" writes, read by the core whenever the gate asks
  // (`rpc.approvalRulesOption`), so an edit here reaches a running session at its next question.
  { id: approvals.RULES_OPTION, label: 'Allowed in this project', type: 'lines', default: '',
    appliesAt: 'runtime', perSession: false, requires: 'approvalGate',
    description: 'Calls the approval gate lets through without asking, one rule per line.',
    more: 'An approval card\'s "Always allow in this project" adds one. A rule is a tool (edit, write, an MCP tool) or a shell command, written bash(npm test); '
      + 'a command ending in * allows every command that starts the same way unless the rest chains, pipes, redirects or '
      + 'substitutes (a semicolon, ampersand, pipe, angle bracket, backtick or $( ), and bash(*) allows every bash command, those included.' },
  // #941: a message when a review or task this session started ends. A pipe's own field: only it has a queue to wait in.
  appToolTexts.runEndMessagesField(),
  ...CALLER_CHOICES.fields,
];

function stripNotOffered(options) {
  const out = { ...(options || {}) };
  for (const id of [...TUI_ONLY, ...SAVED_TRUST_ONLY]) delete out[id];
  return out;
}

/**
 * The same launch as the terminal backend's, driven over RPC: `pi --mode rpc` plus every option that
 * backend would send. The command is resolved to something that runs WITHOUT a shell — on Windows Pi is
 * an npm `.cmd` shim, which a pipe-driven child cannot start directly.
 */
function buildLaunch(ctx = {}) {
  const base = pi.buildLaunch({ ...ctx, options: stripNotOffered(ctx.options) });
  const exec = piExecCommand();
  return {
    ...base,
    command: exec.command,
    args: [...exec.args, '--mode', 'rpc', ...base.args],
    spawnMode: 'argv',
  };
}

// The capability matrix (#439), declared rather than derived. Where the answer is the binary's, it is the
// terminal backend's; where driving it over a pipe changes the answer, it says so.
const capabilities = {
  ...pi.capabilities,
  // It is told which session it is on by `get_state` rather than by a binding extension, and asks again
  // after every settled run — so a move is followed, just not through the live-binding hook.
  liveRebinding: { state: 'no', note: 'follows its session through the RPC state instead of a binding' },
  queuedTurn: { state: 'limited', note: 'the RPC reports the waiting prompts; the turn-hold reads the terminal backend’s record' },
  viewportPaging: { state: 'no', note: 'no terminal — the conversation view scrolls itself' },
  review: { state: 'yes', note: 'a review runs here with the approval gate on; every ask is refused' },
  task: { state: 'yes', note: 'a task runs here with the approval gate on; each ask is shown on the row of the task' },
  mcpReload: { state: 'limited', note: 'a server added to or dropped from the project list reaches the running session through a reload that ends and restarts every server, held to the idle edge; a stdio server needs the session to have started with one, and a server that needs a header only takes effect after a restart' },
  sessionFlow: { state: 'limited', note: 'read through the reader of the terminal Pi backend: one lane, an approval shows only as a denied call when the gate refused it, and risk marks are a built-in pattern list (heuristic) (spec 46)' },
  idleMaintenance: { state: 'limited', note: 'a cache hit is judged from the turn\'s own figures, measured on small prompts only, so it is best effort' },
};

module.exports = {
  id: 'pi-native',
  programStatus: null, // #936: no terminal
  label: 'Pi (GUI)',
  // What tells this backend from its owner in a pair: the renderer reads it, naming no backend (#761).
  modeLabel: 'GUI',
  description: 'Pi driven through its runtime protocol — the conversation drawn by Switchboard, no terminal.',
  tier: 1,
  axis: 'B',
  status: 'ready',
  monogram: 'Pn',
  colour: 'pi',
  // HOW this backend runs: a child process on a pipe, not a PTY. `src/app/terminal/spawn.js` branches on it
  // and the renderer mounts a conversation view instead of a terminal. The core names no backend for either.
  transport: runtimeExtension.TRANSPORT,
  // …and whose transcripts it drives. `backends.openerFor(row)` matches a row's owner and its recorded
  // transport against these two and nothing else.
  transcriptsOf: 'pi',
  // Starts only in a project Pi trusts (#655). Over RPC Pi asks nobody whether a project may load its own
  // settings and extensions, so the spawn path asks the saved answer first and refuses without one.
  trustBeforeStart: true,
  // The protocol half the core drives. Everything in it speaks Pi on one side and the app's own vocabulary
  // on the other — see `./rpc-protocol.js` for the ops.
  rpc: {
    createDecoder: protocol.createDecoder,
    // What a session keeps of the reports its MCP commands make (#910): its decoder, the dialog's rows and the reload's answer share it.
    createInstance: protocol.createInstance,
    // The session's MCP servers (spec 50, #910): a bare `/mcp` opens the dialog, listed through an internal command of the runtime
    // extension; the reload hands the rows to another one over the pipe (O11) and answers from what that reports.
    appCommandOp: protocol.appCommandOp,
    serversCommand: protocol.serversCommand,
    serverList: protocol.serverList,
    mcpReloadCommand: protocol.mcpReloadCommand,
    mcpReloadResult: protocol.mcpReloadResult,
    // Which line answers a request of the core's (Pi's `response` record). Pi also acknowledges a turn
    // line and answers `get_state`/`get_messages`, so it declares neither `sendAcknowledged: false` nor
    // `entriesFromTranscript`. Nor `gracefulStopMs`: Pi writes each session entry synchronously once the
    // session has an assistant reply, and flushes nothing on exit that it held before one — a wait would
    // save nothing, so it is stopped at once as before.
    responseOf: protocol.responseOf,
    // The text of an assistant entry, for a core observer such as the review runner (spec 39).
    assistantTextOf: protocol.assistantTextOf,
    sendCommand: protocol.sendCommand,
    maintenanceCommand: protocol.maintenanceCommand,
    answerStartsTurn: protocol.answerStartsTurn,
    promptTextOf: protocol.promptTextOf,
    usageOf: protocol.usageOf,
    // A turn may carry images (#656), in Pi's `images` field; the limits are the shared ones in
    // `../rpc-shared.js`, since Pi hands the image to whichever provider the session uses.
    imageInput: require('../rpc-shared').IMAGE_INPUT,
    abortCommand: protocol.abortCommand,
    // A steer that is not delivered yet (#995): Pi can only give up its whole queue, so the core sends the others again.
    clearQueueCommand: protocol.clearQueueCommand,
    clearedQueue: protocol.clearedQueue,
    // The input's autocomplete (#643): the commands a `/` can complete to, and one command's arguments.
    commandsCommand: protocol.commandsCommand,
    commandsFromResponse: protocol.commandsFromResponse,
    argumentsCommand: protocol.argumentsCommand,
    stateCommand: protocol.stateCommand,
    messagesCommand: protocol.messagesCommand,
    // `/session` (#643): the command is registered in the runtime extension so Pi resolves the name, and
    // the figures come from here, over the one RPC command that has them.
    statsCommand: protocol.statsCommand,
    statsNotice: protocol.statsNotice,
    // The line under the input (#691) reads the context from the same answer. Pi has no background tasks of
    // its own — a tool runs inside its turn — so it declares no `stopTaskCommand` (#692, spec 30).
    contextCommand: protocol.statsCommand,
    contextFromResponse: protocol.contextFromResponse,
    usageFromResponse: protocol.usageFromResponse,
    // The model is not in that answer; `get_state`, asked anyway for the session id, names it (#692).
    modelFromState: protocol.modelFromState,
    // The model of the running session, picked from the line under the input (#865): Pi's configured models, the switch,
    // and the name the switch answers with.
    modelsCommand: protocol.modelsCommand,
    modelsFromResponse: protocol.modelsFromResponse,
    setModelCommand: protocol.setModelCommand,
    modelFromSwitch: protocol.modelFromSwitch,
    // `/export` and `/copy` (#643), the same shape: the command says it was typed, the answer is asked
    // for here. Each is a PAIR the core feature-checks together — a backend that cannot write a file of
    // its session, or cannot hand back its last reply, declares neither half and the core does nothing.
    exportCommand: protocol.exportCommand,
    exportFileName: protocol.exportFileName,
    exportNotice: protocol.exportNotice,
    lastReplyCommand: protocol.lastReplyCommand,
    lastReplyText: protocol.lastReplyText,
    copiedNotice: protocol.copiedNotice,
    // A `!` line (#643). `shellAbortCommand` is what Stop reaches for while one is running: a plain
    // `abort` is about the agent's turn and leaves a shell line running (measured).
    shellCommand: protocol.shellCommand,
    shellAbortCommand: protocol.shellAbortCommand,
    shellResult: protocol.shellResult,
    // `/tree` (#646): the tree is read over RPC, the move goes through the runtime extension, and the
    // outcome is worded here. The core checks all four together — a backend without a tree declares none.
    treeCommand: protocol.treeCommand,
    treeRows: protocol.treeRows,
    navigateCommand: protocol.navigateCommand,
    navigatedNotice: protocol.navigatedNotice,
    answerCommand: protocol.answerCommand,
    sessionIdFromState: protocol.sessionIdFromState,
    entriesFromMessages: protocol.entriesFromMessages,
    // What the app answers for the approval gate by itself (#731, `./approvals.js`): the session's mode, what
    // the user allowed for the session, and the project's rules in the option named here.
    approvalAutoAnswer: approvals.approvalAutoAnswer,
    approvalRecord: approvals.approvalRecord,
    approvalRulesOption: approvals.RULES_OPTION,
    // The gate's modes (#731): switched in the app alone (`modeLocal`), since Pi has none and the gate's answer
    // is the app's to give. Offered while the gate is on; a session starts in `ask`.
    modeCycle: approvals.MODE_CYCLE,
    modeInfo: approvals.modeInfo,
    modeLocal: true,
    modesOffered: (options) => runtimeExtension.gateOn(options),
    // Both read the options the runtime extension was built from, so the modes follow the gate that exists.
    launchMode: (_options, applied) => (runtimeExtension.gateOn(applied) ? 'ask' : null),
  },
  // The per-spawn extension: the transport marker, and the approval gate (`./runtime-extension.js`). A pair,
  // like the binding and the templates: the release is kept by the core for the exit handler.
  providesRuntimeExtension: true,
  buildRuntimeExtension: ({ dir, tag, options, log } = {}) =>
    runtimeExtension.writeRuntimeExtension({ dir, tag, options, log }),
  releaseRuntimeExtension: (file, log) => runtimeExtension.removeRuntimeExtension(file, log),
  cliHomeEnv: pi.cliHomeEnv,
  prepareIsolatedHome: pi.prepareIsolatedHome,
  changelogSource: null,   // the same CLI as `pi`, which already names its changelog — asking twice lists it twice
  supportsFork: true,      // `pi --mode rpc --fork <id>` — the flag is Pi's, not the mode's
  supportsSubagents: false,
  supportsLiveRebinding: false,
  // The document conventions (#569) work unchanged over RPC: Pi expands a prompt template before it sends
  // a `prompt` command, exactly as it does for a line typed into its TUI.
  providesPromptTemplates: pi.providesPromptTemplates,
  buildPromptTemplates: pi.buildPromptTemplates,
  releasePromptTemplates: pi.releasePromptTemplates,
  // What the session is given beyond its own setup — another CLI's skills and commands (#632) and the
  // subagent tool (#634) — is the same extension over RPC. The subagent's child is a second Pi that does not
  // load this backend's runtime extension, so the approval gate cannot reach the child's own calls — which
  // is why `subagent` is one of GATED_TOOLS (`./runtime-extension.js`): the delegation itself is asked
  // about. Its cost line is part of the tool's result text, so the conversation view shows it as tool
  // output without knowing the tool.
  providesSessionResources: pi.providesSessionResources,
  buildSessionResources: pi.buildSessionResources,
  releaseSessionResources: pi.releaseSessionResources,
  // Per-spawn MCP injection (spec 34, #808): Pi's own quartet — http servers through Pi's built-in client, which the
  // pipe launch loads like the terminal one; its calls reach the approval gate by their `mcp__` name.
  providesMcpInjection: pi.providesMcpInjection,
  acceptsMcpTransports: pi.acceptsMcpTransports,
  buildMcpInjection: pi.buildMcpInjection,
  releaseMcpInjection: pi.releaseMcpInjection,
  // Per-spawn MCP prune (spec 36): declines for now; no `buildMcpPrune` until a step wires one.
  providesMcpPrune: false,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  mcpReload: () => ({ manual: true, auto: 'apply', when: 'idle', removes: 'all' }),
  // The read-only profile a review session starts with (spec 39): the approval gate, so every command, file change
  // and MCP tool is asked for first, and the review runner refuses every ask.
  reviewProfile: () => ({ options: { approvalGate: true } }),
  // #940: the model and the thinking level a caller may pick, each released through a field above.
  childChoices: CALLER_CHOICES.childChoices,
  // The profile a writing task starts with (spec 41 E3, E4): the approval gate on, so every command, file change and
  // MCP tool is asked for first, and each ask reaches the task's row.
  taskProfile: () => ({ options: { approvalGate: true } }),
  // Idle maintenance (spec 45). Measured on Pi 1.1.0: hits up to 300 s after a turn, a miss at 315 s; 270 s leaves a margin.
  // The bound promises no hit (docs/backend-formats.md, "How long Pi's cache holds").
  // Pi 1.5.1 warms an eligible cache itself between runs (`cacheWarming: "idle"`, #861): then this answers `warm: false` and
  // says whose job it is, so the schedule keeps Compact and sends no refresh of its own. See ../pi/cache-warming.js.
  // The argument: which binary and agent directory to read. `env` is the session's own environment (a profile may point
  // Pi at another agent directory); `exe: null` means none found (tests). Without it the global answer applies.
  idleMaintenance: (where = {}) => {
    const dir = where.dir || (where.env ? piTrust.agentDir(where.env) : undefined);
    const byRuntime = cacheWarming.runtimeWarmsIdle({ exe: 'exe' in where ? where.exe : pi.findExecutable, dir });
    return {
      cacheClass: '5m', maxRefreshMs: 270000, warm: !byRuntime, compact: true, callsCold: true,
      ...(byRuntime ? { warmBy: 'runtime', warmNote: 'Keep warm: done by Pi (its cacheWarming setting).' } : {}),
    };
  },
  // The session's flow (spec 46): the transcript is Pi's, read through its owner (`transcriptsOf`); this driver has no reader.
  sessionFlow: pi.sessionFlow,
  readSessionFlow: pi.readSessionFlow,
  // External MCP servers (spec 36): Pi's resources-extension section, so Pi's answer.
  externalMcpTakes: pi.externalMcpTakes,
  // Everything below answers a question about Pi's STORE and FORMAT, which this backend shares.
  resolveLineage: pi.resolveLineage,
  openedWithCommand: pi.openedWithCommand,
  compactionPoint: () => null,   // #957: no launch option of this CLI fixes a compaction size
  contextWindow: pi.contextWindow,
  resumeLaunchOptions: pi.resumeLaunchOptions,
  resumeCwd: pi.resumeCwd,
  readTurnDigest: pi.readTurnDigest,
  transcriptPathFor: pi.transcriptPathFor,
  plansDir: pi.plansDir,
  memorySources: pi.memorySources,
  transcriptAccess: pi.transcriptAccess,
  normalizeTranscriptEntries: pi.normalizeTranscriptEntries,
  rewriteProjectPath: pi.rewriteProjectPath,
  deleteSessions: pi.deleteSessions,
  projectTrust: pi.projectTrust,
  // #632: the same binary takes over the same resources, and the same trust rule decides the project half.
  sharedResources: pi.sharedResources,
  acceptsSharedResources: pi.acceptsSharedResources,
  // Pi's rule without the per-run override, which this backend does not offer (see SAVED_TRUST_ONLY).
  trustsProjectResources: (ctx = {}) => pi.trustsProjectResources({ ...ctx, options: stripNotOffered(ctx.options) }),
  declinesSharedResource: pi.declinesSharedResource,
  caveat: pi.caveat,
  // Spec 47 (#870): the transcript is Pi's; what Pi's parser answers is this driver's answer.
  reportsChanges: pi.reportsChanges,
  reportsTurns: pi.reportsTurns,
  keepOldSearchText: pi.keepOldSearchText,
  // Spec 48 (#877): the transcript and its figures are Pi's.
  cacheAccounting: pi.cacheAccounting,
  costSettled: pi.costSettled,
  // Spec 48 V11 (#883): declines. Its owner Pi has no usage reading, so there is no window to project.
  reportsUsageWindows: false,
  capabilities,
  configFields,
  buildLaunch,
  // Driven over a pipe: a first prompt is sent as a turn, never put on the command line (#888).
  initialPromptArgs: null,
  probe: pi.probe,
  findExecutable: pi.findExecutable,
  listModels: pi.listModels,
  skillInvocation: pi.skillInvocation,
  listResources: pi.listResources,
  contextFiles: pi.contextFiles,
  // #803: the same CLI's packages, as Pi lists them.
  listPlugins: pi.listPlugins,
  listApps: pi.listApps,
  expandResource: pi.expandResource,
  resourceEditing: pi.resourceEditing,
  resourceScaffolds: pi.resourceScaffolds,
  PARSER_SCHEMA_VERSION: pi.PARSER_SCHEMA_VERSION,
};
