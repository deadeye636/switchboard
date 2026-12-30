// backends/codex-native/index.js — Codex driven over `codex app-server` instead of a terminal (#734, spec 49).
//
// The terminal backend in `../codex/` starts Codex' TUI in a PTY and reads the rollout it leaves on disk. This one starts
// the INSTALLED Codex as `codex app-server` and speaks its JSON-RPC over a pipe: the app draws the conversation itself
// (`src/renderer/session/conversation-view.js`) and sends turns, steers, stops and answers through it. Whoever wants Codex'
// own TUI keeps the other backend, and any session opens in either.
//
// SAME BINARY, SAME STORE. Everything that is a property of Codex rather than of how it is driven is the other backend's
// answer, forwarded rather than copied: its store, its parser version, its trust answer, its resources and plugins. The same
// argument `../claude-native/` and `../pi-native/` make.
//
// THE ROWS STAY CODEX'. This backend declares no discovery, no parser and none of the hooks that pair a live session with
// its record: the protocol names the thread. A thread it started carries a marker (`../codex/transport-marker.js`), Codex'
// parser records it as the row's `transport`, and `backends.openerFor(row)` hands such a row to this backend. Switched off,
// the row goes back to the terminal backend.
//
// NO LOGIN, NO TOKEN. This backend runs the CLI the user installed and signed in to, and handles no credential. A Codex that
// is not signed in says so in its own words, on screen.
'use strict';

const codex = require('../codex');
const appToolTexts = require('../app-tool-texts');
const { TRANSPORT } = require('../codex/transport-marker');
const { resumedPermissions } = require('../codex/resumed-permissions');
const { resolveExecutable } = require('./executable');
const { installedVersion, refusalFor } = require('./version');
const { launchInit } = require('./launch-init');
const protocol = require('./rpc-protocol');
const items = require('./items');
const { IMAGE_INPUT } = require('../rpc-shared');

// #940, #946: what a calling session may pick for a review or task on this backend, released in its settings.
const CALLER_CHOICES = appToolTexts.callerChoiceFields({ effortOption: 'effort', effortWord: 'Reasoning effort', fixed: 'approval policy and the sandbox',
  effortNote: 'Persistent cannot be released, because a review or task has a time limit.' });

// Codex' skill marker: `$name`, standing as a word of its own. What may follow it is a space, the end, or punctuation.
const MARKER_END = '(?=$|[\\s,;!?)]|[.:](?:\\s|$))';
const SKILL_MARKER = new RegExp(`(?:^|\\s)\\$([A-Za-z0-9](?:[\\w.:-]*[\\w-])?)${MARKER_END}`, 'g');

// Codex' own declarations, so a list or a caveat changed there reaches this dialog too, and the values are stored once for
// both modes (src/shared/backend-modes.js). Each of the first four has a field in app-server's protocol; the terminal's other
// options are flags of its command line, and none of them has been measured here (spec 49 O4). The tool-group toggles
// open a group of the per-spawn MCP server (spec 49, "The app's MCP servers", #911); a group opens only for a toggle declared here.
// `diffTool` is back since #912: a decision later than Codex waits reaches it as a message (spec 49, "The diff group").
// Who answers Codex' approvals (#990). An option of this backend's own: terminal Codex is not measured. Empty sends nothing, so
// `approvals_reviewer` in the user's config.toml decides, else Codex, which from 0.180.0 on reviews by itself where its sandbox
// is on. The id differs from the profiles' `approvalsReviewer` on purpose: a review or task names that one, which wins and is
// held to (`./launch-init.js`), so no stored value of this field loosens its start. A finished one that is resumed is the user's.
const WHO_APPROVES = { id: 'whoApproves', label: 'Who approves', type: 'select',
  choices: ['', 'user', 'auto_review'], choiceLabels: { '': 'Codex\' own setting', user: 'You', auto_review: 'Codex' }, default: '',
  description: 'Who answers when Codex asks for an approval.',
  more: 'You: every request comes as a card in the conversation. Codex: its automatic reviewer decides, also about writing outside the project. '
    + 'Codex\' own setting is approvals_reviewer in config.toml; without it, Codex 0.180 and later reviews by itself where its sandbox is on, and no card appears. '
    + 'An existing session keeps its last choice until another one is set. Reviews and tasks start under their own rule.' };

const configFields = [
  ...['model', 'effort', 'approvalMode', 'sandbox', 'diffTool', 'discoveryTools', 'reviewTools', 'taskTools', 'browserTools', 'sshTools', 'contextTools', 'docsTools']
    .map(id => codex.configFields.find(f => f.id === id)).filter(Boolean)
    .flatMap(f => (f.id === 'sandbox' ? [f, WHO_APPROVES] : [f])),
  // #941: a message when a review or task this session started ends. A pipe's own field: only it has a queue to wait in.
  appToolTexts.runEndMessagesField(),
  ...CALLER_CHOICES.fields,
];

function findExecutable() {
  return resolveExecutable().file;
}

/**
 * Is there a Codex this backend can start? Finding it is all the registry's `list()` pays for. The version floor needs a
 * child process, so it is checked only when a session is about to start (`{ launch: true }`, from the spawn path) and
 * answers a Promise there — see `./version.js`.
 */
function probe({ launch = false } = {}) {
  const { file, reason } = resolveExecutable();
  if (!file) return { ok: false, reason };
  if (!launch) return { ok: true, exe: file };
  return installedVersion(file).then((version) => {
    const refusal = refusalFor(version);
    return refusal ? { ok: false, reason: refusal } : { ok: true, exe: file };
  });
}

/**
 * The launch: the program itself, because a child on a pipe has no shell to find it through an npm shim, and one argument.
 * Which conversation to open, and with which options, is said over the pipe (`init`, spec 49 P3).
 */
function buildLaunch({ cwd, resume, sessionId, forkFrom, options, startedAs } = {}) {
  return {
    command: findExecutable() || 'codex',
    args: ['app-server'],
    env: {},
    cwd,
    spawnMode: 'argv',
    init: launchInit({ cwd, resume, sessionId, forkFrom, options: resumedPermissions(options, { resume, startedAs }) }),
  };
}

// The capability matrix (#439). Where the answer is the binary's or the store's, it is Codex'; where driving it over a pipe
// changes the answer, or where the row's owner already answers, it says so.
const capabilities = {
  ...codex.capabilities,
  quota: { state: 'no', note: 'shown for the terminal Codex backend, whose account this is' },
  usageWindows: { state: 'no', note: 'the terminal Codex backend reads the account, and keeps it shown while this one is on (#885)' },
  mcpInject: { state: 'limited', note: 'the servers are fixed for the process (-c overrides survive a reload, a changed list needs a restart); under approval policy never every call that needs an approval fails' },
  mcpReload: { state: 'limited', note: 'a manual reload re-reads config.toml for the running thread (a server added there starts); the servers the app gave at launch (-c) are fixed for the process, so a changed project list gives a restart notice and no reload' },
  review: { state: 'yes', note: 'in Codex\' read-only sandbox, asking nothing; a command the user\'s own Codex rules allow still runs outside it, and so does a tool whose server says it only reads' },
  task: { state: 'yes', note: 'asks before every command and file change; a command the user\'s own Codex rules allow is not asked about' },
  idleMaintenance: { state: 'limited', note: 'a cache hit is judged from the turn\'s own figures; how long the cache holds was measured once per gap, on one model' },
  skillInvoke: { state: 'yes', note: 'the running app-server lists enabled skills and accepts a selected skill by name and path' },
  viewportPaging: { state: 'no', note: 'no terminal — the conversation view scrolls itself' },
};

module.exports = {
  id: 'codex-native',
  programStatus: null, // #936: no terminal
  label: 'Codex (GUI)',
  // What tells this backend from its owner in a pair: the renderer reads it, naming no backend (#761).
  modeLabel: 'GUI',
  description: 'Codex driven over its app-server protocol — the conversation drawn by Switchboard, no terminal.',
  tier: 1,
  axis: 'B',
  status: 'ready',
  monogram: 'Xn',
  // Codex' colour with a monogram of its own, so the two Codex backends are told apart in every list that draws a badge.
  colour: 'codex',
  // HOW this backend runs: a child on a pipe (`src/app/agent-rpc.js`), and whose transcripts it drives.
  transport: TRANSPORT,
  transcriptsOf: 'codex',
  // App-server asks nobody whether a folder is trusted: it silently leaves the project's own configuration out of one that is
  // not (measured). So the spawn path asks Codex' saved answer first and refuses without one (#655).
  trustBeforeStart: true,
  rpc: {
    // A steer and a stop name the turn that runs, so every session has a protocol of its own; it adds the handshake, the
    // decoder, the commands and the conversation so far.
    createInstance: protocol.createInstance,
    responseOf: protocol.responseOf,
    answerStartsTurn: protocol.answerStartsTurn,
    answerCommand: protocol.answerCommand,
    promptTextOf: protocol.promptTextOf,
    entryKey: items.entryKey,
    imageInput: IMAGE_INPUT,
    modeCycle: protocol.MODE_CYCLE,
    modeInfo: protocol.modeInfo,
    // The text of an assistant entry, for a core observer (spec 39).
    assistantTextOf: items.assistantTextOf,
    // The server dialog (spec 50, O6): rows from the thread's startup notifications, which the instance holds (`serversNow`).
    appCommandOp: protocol.appCommandOp,
    commandsNow: protocol.commandsNow,
    // Every `$name` in a prompt, Codex' skill marker, in order, to check before the turn. The core takes the first that names
    // a skill of this session; a word that names none (`$5`, `$var`) is text.
    typedSkills: text => [...String(text).matchAll(SKILL_MARKER)].map(m => m[1]),
    // Is a skill's invocation in the text as a word of its own? A name may hold a space, so the text is not split.
    mentionsSkill: (text, invocation) => !!invocation
      && new RegExp(`(?:^|\\s)${String(invocation).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${MARKER_END}`).test(String(text)),
    serverList: protocol.serverList,
    // The manual reload (spec 50, O1): Codex re-reads its own configuration; the core sends no rows for it.
    mcpReloadCommand: protocol.mcpReloadCommand,
    mcpReloadResult: protocol.mcpReloadResult,
  },
  cliHomeEnv: codex.cliHomeEnv,
  prepareIsolatedHome: codex.prepareIsolatedHome,
  changelogSource: null,   // the same CLI as `codex`, which already names its changelog — asking twice lists it twice
  supportsFork: true,      // `thread/fork` (measured)
  supportsSubagents: false,
  supportsLiveRebinding: false,
  // Per-spawn MCP injection (spec 34) and the project's external servers (spec 36), taken from terminal Codex: the same `-c
  // mcp_servers.*` rows after `app-server`, secrets only in the child's environment. Measured over app-server (spec 49, "Measured
  // (T12)", Codex 0.174.0): bearer http, http with another header and stdio each connect, list and call; `on-request` asks per
  // call through `mcpServer/elicitation/request`, `never` fails every call.
  providesMcpInjection: true,
  acceptsMcpTransports: codex.acceptsMcpTransports,
  buildMcpInjection: codex.buildMcpInjection,
  releaseMcpInjection: codex.releaseMcpInjection,
  externalMcpTakes: codex.externalMcpTakes,
  // Per-spawn MCP prune (spec 36): declines, as the terminal backend does.
  providesMcpPrune: false,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  // No automatic reload (-c rows are fixed per process): a changed list is a restart notice. `removes`: a server dropped from
  // config.toml goes on a manual reload, an app-given one stays.
  mcpReload: () => ({ manual: true, auto: 'notice', when: 'any', removes: 'dynamic-only' }),
  // A review (spec 39) and a task (spec 41), as measured (spec 49, "A review or a task on Codex"). `approvalsReviewer: 'user'` in
  // both: Codex' own automatic reviewer, which a user may have configured, let every write through without a question.
  // A review asks nothing and Codex' sandbox refuses its writes; a command the user's own Codex rules allow still runs.
  reviewProfile: () => ({ options: { approvalMode: 'never', sandbox: 'read-only', approvalsReviewer: 'user' } }),
  // `untrusted` is the one policy that asks before every command and patch: Codex dropped it from its command line, not from this
  // protocol. No sandbox under it, because a command the user allowed would fail there and be asked about a second time.
  taskProfile: () => ({ options: { approvalMode: 'untrusted', sandbox: 'danger-full-access', approvalsReviewer: 'user' } }),
  // The model and the effort only: the three values of the profiles above are never a caller's to set.
  childChoices: CALLER_CHOICES.childChoices,
  // Idle maintenance (spec 45). The cache held for 30 minutes and not for 60 (docs/backend-formats.md), so 25 is inside it; a
  // miss read nothing at all, so it can be called.
  idleMaintenance: () => ({ cacheClass: '30m', maxRefreshMs: 1500000, warm: true, compact: true, callsCold: true }),
  // The session's flow (spec 46): the rollout is Codex', read through its owner; this driver has no reader.
  sessionFlow: codex.sessionFlow,
  readSessionFlow: codex.readSessionFlow,
  // Everything below answers a question about Codex' STORE and FORMAT, which this backend shares.
  resolveLineage: codex.resolveLineage,
  openedWithCommand: codex.openedWithCommand,
  compactionPoint: () => null,   // #957: no launch option of this CLI fixes a compaction size
  contextWindow: codex.contextWindow,
  resumeLaunchOptions: codex.resumeLaunchOptions,
  readTurnDigest: codex.readTurnDigest,
  transcriptPathFor: codex.transcriptPathFor,
  plansDir: codex.plansDir,
  memorySources: codex.memorySources,
  transcriptAccess: codex.transcriptAccess,
  rewriteProjectPath: codex.rewriteProjectPath,
  deleteSessions: codex.deleteSessions,
  projectTrust: codex.projectTrust,
  listResources: codex.listResources,
  contextFiles: codex.contextFiles,
  skillInvocation: ({ name }) => (name ? `$${name}` : null),
  listPlugins: codex.listPlugins,
  listApps: codex.listApps,
  listModels: codex.listModels,
  expandResource: codex.expandResource,
  resourceEditing: codex.resourceEditing,
  resourceScaffolds: codex.resourceScaffolds,
  // What another CLI may take over from Codex is offered once, by the terminal backend: the files are the same.
  sharedResources: null,
  reportsChanges: codex.reportsChanges,
  reportsTurns: codex.reportsTurns,
  keepOldSearchText: codex.keepOldSearchText,
  cacheAccounting: codex.cacheAccounting,
  costSettled: codex.costSettled,
  // It declares no usage of its own; the owner's reading carries the windows (#885).
  reportsUsageWindows: false,
  capabilities,
  configFields,
  buildLaunch,
  // Driven over a pipe: a first prompt is sent as a turn, never put on the command line (#888).
  initialPromptArgs: null,
  probe,
  findExecutable,
  PARSER_SCHEMA_VERSION: codex.PARSER_SCHEMA_VERSION,
};
