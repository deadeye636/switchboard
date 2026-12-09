// backends/agy/index.js — the Antigravity CLI (`agy`) backend descriptor (Axis B: own binary, own store).
//
// agy is Google's successor to the retired Gemini CLI — a single Go binary at %LOCALAPPDATA%\agy\bin\
// agy.exe (a REAL .exe on PATH, not a .cmd shim). It signs in with a Google account and imports an
// existing ~/.gemini config on first run, which is why its data lives UNDER ~/.gemini, not ~/.agy.
//
// Store: ~/.gemini/antigravity-cli/conversations/<conversation-id>.db — one SQLite DB per conversation.
// So this is a FILE-mode backend (one transcript file per session) and composes backends/file-store.js
// for discovery/watching/identity, exactly like Codex and Pi — but the file's CONTENT is a database, so
// the parser reads it with the shared dual SQLite driver, the way Hermes reads its store.
//
// Recon: docs/backend-formats.md "agy (Antigravity CLI)" + `agy --help` / `agy models` on a real
// install (v1.1.1), re-measured on 1.1.26 for the model list (#539) and 1.2.14 for launch options.
// Everything the parser does is documented there.
'use strict';

const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const parser = require('./parser');
const resources = require('./resources');
const mcpInject = require('./mcp-inject');
const { createFileStore, findOnPath } = require('../file-store');
const { PROBE_STDIO, cliComplaint } = require('../cli-probe');
const { deleteTranscripts } = require('../delete-sessions');
const { deriveState, deriveStateFromDb } = require('./state');
const { changelogSource } = require('./changelog');

// The store root. agy documents no env override (it imports ~/.gemini and writes there), so the path is
// fixed; `setRoot()` exists only so a test can point it at a fixture dir. Resolved lazily — the root can
// move under a test between calls.
let _root = null;

function conversationsRoot() {
  if (_root) return _root;
  // SWITCHBOARD_STORE_AGY isolates our scan (demo/sandbox — scripts/demo-start.js); it names the
  // conversations dir directly (agy has no CLI env for it).
  return process.env.SWITCHBOARD_STORE_AGY
    || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');
}

function setRoot(dir) {
  _root = dir || null;
}

// agy's own launch options — taken from its real `agy --help` (v1.1.1+). The model field uses
// backend-owned discovery (`agy models`) because the advertised model ids drift independently of the
// descriptor.
//
// Also left out: `--project`/`--new-project`/`--agent` (agy's own project/agent selection, orthogonal to
// how Switchboard groups a cwd), and `--print`/`--prompt`/`-i` (non-interactive — we run the TUI).
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;

// How long the model probe may take before it is called a failure (#540).
//
// Measured on a 1.1.26 install: 2.0-4.4 s warm across six runs, and 8159 ms on a cold one — over the 8 s
// this used to allow, so a probe that was about to answer was reported as broken. The call fetches the
// list over the network, so the cold case is the shape rather than an outlier.
//
// Generous on purpose. This does NOT run on the scan path — only a user opening the model field reaches
// it, and the answer is then cached for ten minutes — so the cost of waiting longer is a slower dropdown
// once, while the cost of cutting it short is a control that says the CLI is broken when it is not.
const MODEL_PROBE_TIMEOUT_MS = 20 * 1000;
let _modelCache = null; // { at, models }

/**
 * `agy models` output -> `[{ id, label }]`.
 *
 * **Two shapes, and both have to work** (#539). 1.1.26 prints `<id><TAB><human label>` per line; the
 * version this was first written against printed the id alone. The old parser kept only lines with no
 * whitespace in them at all — right for the old shape, and it silently dropped EVERY line of the new one.
 * The probe answered `{ ok: true, models: [] }`, so the picker went blank with nothing to explain it: an
 * empty list is indistinguishable from a backend that has no models.
 *
 * A line with whitespace but no tab is still not a model. That is what kept a stray status line out — agy
 * prints "Fetching available models..." on stderr today, but that is its choice and not a guarantee — and
 * an id with a space in it is not an id.
 */
function parseModelList(output) {
  const models = [];
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    const id = (tab === -1 ? line : line.slice(0, tab)).trim();
    if (!id || /\s/.test(id)) continue;
    const label = tab === -1 ? '' : line.slice(tab + 1).trim();
    models.push({ id, label: label || id });
  }
  return models;
}

function listModels() {
  const now = Date.now();
  if (_modelCache && now - _modelCache.at < MODEL_CACHE_TTL_MS) {
    return Promise.resolve({ ok: true, models: _modelCache.models, cached: true });
  }
  const exe = findExecutable() || 'agy';
  // stdin closed (#532): `agy models` read standard input before 1.1.23 and hung on an open pipe.
  const res = spawnSync(exe, ['models'], { encoding: 'utf8', timeout: MODEL_PROBE_TIMEOUT_MS, windowsHide: true, stdio: PROBE_STDIO });
  if (res.error || res.status !== 0) {
    // NOT `res.error.message`. A spawn errno names the executable it failed on — an absolute path, into a
    // message the user reads (#540). What a person can act on is that it took too long and where the time
    // goes; what the CLI itself printed is the only other thing worth passing on.
    const timedOut = !!(res.error && (res.error.code === 'ETIMEDOUT' || res.error.killed));
    const reason = timedOut
      ? `agy did not answer within ${Math.round(MODEL_PROBE_TIMEOUT_MS / 1000)} seconds. It fetches the list over the network — try again, or type the model id.`
      : (cliComplaint(res.stderr) || 'Could not list agy models.');
    return Promise.resolve({ ok: false, reason });
  }
  const models = parseModelList(res.stdout);
  _modelCache = { at: Date.now(), models };
  return Promise.resolve({ ok: true, models, cached: false });
}

const configFields = [
  { id: 'model', label: 'Model', type: 'text', default: '', modelDiscovery: true,
    description: 'Model id the agent should use. Empty = agy\'s own default.' },
  { id: 'mode', label: 'Execution mode', type: 'select',
    choices: ['', 'accept-edits', 'plan'], choiceLabels: { '': 'agy\'s default' }, default: '',
    description: 'accept-edits auto-applies file edits; plan makes it plan without acting. Empty = agy\'s default.' },
  { id: 'effort', label: 'Reasoning effort', type: 'select',
    choices: ['', 'low', 'medium', 'high', 'max'], choiceLabels: { '': 'agy\'s default' }, default: '',
    description: 'Reasoning effort for this session. Empty = agy\'s default.' },
  { id: 'sandbox', label: 'Sandbox', type: 'toggle', default: false,
    description: 'Run with terminal restrictions enabled (agy\'s `--sandbox`).' },
  { id: 'skipPermissions', label: 'Skip permission prompts', type: 'toggle', default: false,
    description: 'Auto-approve every tool request for this session. Dangerous: commands run without asking.' },
  { id: 'addDirs', label: 'Additional directories', type: 'text', default: '',
    description: 'Comma-separated extra directories to add to the workspace, alongside the project.' },
  { id: 'diffTool', label: 'Offer the diff tool', type: 'toggle', default: false, appliesAt: 'spawn',
    description: 'Offers Switchboard\'s diff-review tool to the agent through a per-session MCP server registered in the project\'s .agents folder. It is an offer, not a redirect: the agent has to choose the tool, agy\'s own approval prompt still runs, and Switchboard never edits your files — an accepted change is applied by the agent\'s own tool.' },
  { id: 'discoveryTools', label: 'Offer the session discovery tools', type: 'toggle', default: false, appliesAt: 'spawn',
    description: 'Offers read-only discovery tools (list this project\'s sessions, read the last turns of one, list and read its handoff packets) to the agent through the same per-session MCP server as the diff tool. What an agent reads there may come from sessions of ANY backend in the same project, so a conversation of one vendor can reach another vendor\'s model. It is an offer: the agent has to choose the tool, agy\'s own approval prompt still runs, and nothing is written.' },
  // Spec 39 via #808 (E13 b): the `review` group in the same per-session plugin bundle. Handle and poll, so agy's
  // tool-call timeout (measured, spec 41 P4) never meets a long call: `startReview` answers an id at once.
  { id: 'reviewTools', label: 'Offer the review tools', type: 'toggle', default: false, appliesAt: 'spawn',
    description: "Offers two tools that let this agent ask another backend's agent for a review: startReview and reviewResult. When the agent uses them, Switchboard starts a session of that backend in this folder, as a row in the sidebar under this one, sends it the agent's prompt, and gives the answer back. The prompt and any file of this project that the other agent reads go to that backend's vendor, and the run uses that backend's account and quota. The other agent runs read-only (Claude's plan mode, Pi's approval gate; Switchboard refuses every action it asks about), one review at a time, for at most 10 minutes. Read-only is enforced by those modes, not by a sandbox. It is an offer: the agent has to choose the tool, and agy's own approval prompt still runs." },
  { id: 'taskTools', label: 'Offer the task tools', type: 'toggle', default: false, appliesAt: 'spawn',
    description: "Offers two tools that let this agent hand a task that may change files to another backend's agent: startTask and taskResult. When the agent uses them, Switchboard makes a git worktree of this project on a branch of its own (in Switchboard's data folder, outside the project), starts a session of that backend there, as a row in the sidebar under this one, sends it the agent's prompt, and gives its summary and the branch back. The prompt and any file of this project that the other agent reads go to that backend's vendor, and the run uses that backend's account and quota. Nothing is merged into the project. The other agent starts in a mode that asks before edits and commands (Claude's default mode, Pi's approval gate), and each question waits for you on its row: unanswered after 10 minutes, it is refused and the task ends. The worktree and the questions are what Switchboard asks of that CLI, not a sandbox: its own allow rules can let an edit or a command through without a question, and a path outside the worktree is not blocked. It starts only in a project the target backend already trusts. One task at a time, for at most 30 minutes. It is an offer: the agent has to choose the tool, and agy's own approval prompt still runs." },
];

/** A comma-separated text field -> a list. Empty entries are dropped, not passed as empty flags. */
function splitList(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Build the agy launch. Returns CLEAN ARGV (spawnMode 'argv') — agy is a real .exe, so it spawns
 * directly (no .cmd shim, no shell), and shell quoting would only mangle its arguments.
 *   new:    `agy`                          (interactive TUI)
 *   resume: `agy --conversation <id>`      (binary-bound, §5.11 — no cross-binary resume)
 *
 * Fork is NOT supported (supportsFork: false): agy has no fork flag, and `forkFrom` is ignored so the
 * Fork button never launches an unrelated session in its place.
 */
function buildLaunch({ cwd, resume, sessionId, options } = {}) {
  const opts = options || {};
  const args = [];

  if (resume && sessionId) {
    // A subagent row's id is not a conversation id (#739); agy resumes the conversation behind it.
    args.push('--conversation', parser.conversationIdOf(sessionId));
  }

  if (opts.model) args.push('--model', String(opts.model));
  if (opts.mode) args.push('--mode', String(opts.mode));
  if (opts.effort) args.push('--effort', String(opts.effort));
  if (opts.sandbox) args.push('--sandbox');
  if (opts.skipPermissions) args.push('--dangerously-skip-permissions');
  for (const dir of splitList(opts.addDirs)) args.push('--add-dir', dir);

  // agy authenticates itself from its own Google sign-in (imported ~/.gemini). We inject nothing and
  // never read its credential files — the same stance as Hermes.
  return { command: 'agy', args, env: {}, cwd, spawnMode: 'argv' };
}

/** Is agy actually installed? On Windows it is a real `agy.exe` on PATH (not a .cmd shim). */
function findExecutable() {
  return findOnPath('agy');
}

/**
 * { ok, reason }. Without this, an enabled-but-not-installed agy is offered in the picker and the launch
 * drops a raw `'agy' is not recognized...` into the tab — the failure D15 exists to prevent.
 */
function probe() {
  const exe = findExecutable();
  if (!exe) {
    return {
      ok: false,
      reason: 'The agy executable was not found. Install the Antigravity CLI and add agy to PATH.',
    };
  }
  return { ok: true, exe };
}

// --- the file-store seam (discovery, watching, and the two identity hooks) ---
//
// agy names its own conversation (the `.db` basename), so the id we launch under is not the id it
// records — the same problem Codex and Pi have, solved in the same place (#156). agy declares only what
// is its own: where the store is, what a transcript file is called, and how a filename names a session.
const store = createFileStore({
  root: conversationsRoot,
  matches: (name) => name.endsWith('.db'),
  parseSession: parser.parseSession,
  // `<conversation-id>.db`
  refSuffix: (sessionId) => `${sessionId}.db`,
});

/** Busy/idle for a live session, read from the conversation DB `matchLiveSession` returned. */
function liveState(ref, ctx = {}) {
  return deriveStateFromDb(ref, Date.now(), ctx);
}

module.exports = {
  id: 'agy',
  // Where this CLI publishes what changed (#528). The core knows none of these pages; it asks each
  // backend, and a backend without a public changelog simply declares nothing.
  changelogSource,
  // Where the CLI ITSELF writes (#241) — agy offers NO env var for its conversations dir (see
  // conversationsRoot: the path is fixed under ~/.gemini/antigravity-cli). So an isolated instance can
  // point our scan at a demo store, but cannot move agy's own writes there. Declining is the honest
  // answer; a made-up variable would look like isolation and silently not be one.
  cliHomeEnv: () => null,
  label: 'Antigravity CLI',
  description: "Google's terminal coding agent.",   // shown in the Backends settings list (#212)
  tier: 1,
  axis: 'B',
  status: 'ready',
  monogram: 'Ag',
  colour: 'agy',
  // MEASURED in a live session, not read off its keymap: the bare keys do NOTHING in agy — the history
  // only pages under Shift, which is xterm's own scrollback, so the TUI is not using them. What stood
  // here before ("agy's navigation and edit areas handle PageUp/PageDown themselves") was a reading.
  pageKeyTarget: 'viewport',
  // MEASURED in a real pty: agy's composer inserts a newline on the kitty protocol's CSI 13;2u, so
  // Shift+Enter already worked here before #493 and keeps the sequence it was measured on.
  newlineKeySequence: '\x1b[13;2u',
  // No confirmed fork flag — declaring false HIDES the Fork button for agy's sessions rather than
  // launching an unrelated empty session when it is pressed.
  supportsFork: false,
  // Subagents (#739): each one agy spawns writes a conversation `.db` of its own, and the parser keys it
  // under its root session (`parentSessionId` + `agentId`, the fields Claude's subagent rows carry), so it
  // nests in the sidebar instead of standing as a session the user never started. Read through the same
  // export as any agy conversation.
  //
  // What it does NOT have is the seam's fourth part, the live drive: `detectSubagentTransitions` is only
  // driven from Claude's store watch, and finding a session's children here means opening every
  // conversation database — the scan does that off the main thread and stores the answer in the cache,
  // which is what the sidebar and the viewer read. So `listSubagents` answers `null` ("nothing to watch"),
  // and there is no live spawn/finish status for an agy subagent. Declared `limited` below for that reason.
  supportsSubagents: true,
  listSubagents: () => null,
  // agy names no agent type or task description in a field that has been measured (#739).
  subagentMeta: () => null,
  // `agy-sub:<root>:<conversation>` — agy's own id space, kept apart from Claude's `sub:` one.
  subagentSessionId: parser.subagentSessionId,
  // Lineage (#193): agy's `.db` has a `parent_references` table, but it is an unschema'd protobuf blob and
  // no forked/parent agy conversation was available to reverse-engineer what it points at. Declares none
  // until the reference is verified against a real forked trajectory (honest gap).
  resolveLineage: () => null,
  // A session's opening slash command (#229): not measured against a real agy conversation, and its
  // transcript is a protobuf blob rather than lines of markup. Declines on purpose.
  openedWithCommand: () => null,
  // How full the context window is (#620): its per-generation metadata is an unschema'd protobuf blob, so
  // no token count can be read out of it without a measured field map. Declines.
  contextWindow: () => null,
  // The launch option a resume should carry (#754): the store holds only a display string for the model,
  // and the launch flag takes another spelling with no mapping. Declines on purpose.
  resumeLaunchOptions: () => null,
  // The recent turns as neutral messages (#507), through the same reader the viewer uses.
  readTurnDigest: (row, opts) => (row ? require('./turn-digest').readTurnDigest(row.filePath || null, opts) : null),
  // agy keeps sessions in per-conversation SQLite DBs — row.filePath if the row has one, else null (#211).
  transcriptPathFor: (row) => (row && row.filePath) || null,
  listResources: resources.createListResources({ conversationsRoot }),
  // #803: agy's `config/config.json` keeps a plugins map that is deliberately not read (`./resources.js`),
  // so it states no plugin's on/off. The core lists its plugin directory from `listResources` instead.
  listPlugins: null,
  listApps: null,
  // What another backend may take over from this one (#632): the global skills directory (#611). Its
  // folder shape is inferred from plugin bundles (see `./resources.js`), not yet from a hand-made skill,
  // and the listing names no commands, so there is no command dialect to declare.
  sharedResources: { sources: ['skills-directory'], commandDialect: null },
  expandResource: resources.expandResource,   // one level into a listed directory (#440)
  // agy lists markdown instructions and a JSON settings file; nothing else is offered for editing (#441).
  resourceEditing: { extensions: ['.md', '.markdown', '.json'] },
  // agy DOES list a global skills directory since #611, so the old reason for this ("nothing to scaffold")
  // is gone. It stays empty on a narrower one: a scaffold writes a starter file, and the shape agy expects
  // in `config/skills/` is assumed rather than measured (see the note in resources.js). Writing a starter
  // in a layout the CLI may not read is worse than offering no "New" at all. The visible cost is stated so
  // nobody has to rediscover it: `plans-memory.js` keeps an empty directory's group only when a scaffold
  // names its source, so agy's skills group disappears while the directory is empty (#441).
  resourceScaffolds: [],
  // agy keeps no plans store (#227).
  plansDir: () => null,
  // agy's per-project instruction file is GEMINI.md (#227) — it used to be guessed under Claude's branch.
  memorySources: (scope) => {
    if (!scope || !scope.projectPath) return [];
    const short = require('../../session/derive-project-path').projectShortName(scope.projectPath);
    return [{ kind: 'file', path: path.join(scope.projectPath, 'GEMINI.md'), displayPath: short + '/', source: 'project' }];
  },
  // The `.db` is a binary SQLite/protobuf file, NOT a text transcript — so it EXPORTS its messages (like
  // Hermes) rather than being read as JSONL. It is still discovered as a file (the file store scans,
  // watches and reconciles it), but the viewer and the handoff read it through `readMessages`, never the
  // raw path. Leaving it as 'file' let read-session-jsonl hand the binary blob to the JSONL reader and
  // the handoff to a fresh agent.
  transcriptAccess: 'export',
  // Per-spawn MCP injection (spec 34): a workspace plugin bundle under the project's `.agents/`, one dir per
  // session, removed on release. agy reads its servers over HTTP only here. See `./mcp-inject.js`.
  providesMcpInjection: true,
  acceptsMcpTransports: ['http', 'stdio'],
  buildMcpInjection: mcpInject.buildMcpInjection,
  releaseMcpInjection: mcpInject.releaseMcpInjection,
  // Per-spawn MCP prune (spec 36): declines for now; no `buildMcpPrune` until a step wires one.
  providesMcpPrune: false,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  mcpReload: () => null,
  // Not a review target (spec 39): a review runs on a pipe, and agy has no pipe driver here.
  reviewProfile: () => null,
  // Not a task target (spec 41 E4): a task runs on a pipe, and agy has no pipe driver here.
  taskProfile: () => null,
  // No idle maintenance (spec 45 E2): a terminal has no way in that cannot race the composer, and agy has no pipe driver here.
  idleMaintenance: () => null,
  // No session flow (spec 46, #826): the conversation is protobuf in a database, with no readable token counts (see
  // `contextFill`), so there is no checkpoint to draw. An honest decline, not a fake read.
  sessionFlow: () => null,
  readSessionFlow: () => null,
  // External MCP servers (spec 36): stdio (with `cwd`) and http, written into the plugin bundle's mcp_config.json.
  externalMcpTakes: { transports: ['stdio', 'http'], cwd: true },
  // The capability matrix's answers for agy (#439) — declared, not derived from hook presence; see
  // `src/backends/capabilities.js` for why, and for the catalog these ids come from.
  // Spec 47 (#870): declines by owner decision (2026-11-17). A step's readable strings are scraped from a schema-less
  // protobuf blob, so an agy update could make an extractor under-report silently (docs/backend-formats.md, File edits,
  // commits and pushes; spec 47 section 2).
  reportsChanges: false,
  // Spec 48 (#877): no token or cache usage found in the store (T1), the parser writes totals of 0 and no `costStatus`.
  cacheAccounting: 'none',
  costSettled: () => false,
  // Spec 48 V11 (#883, E6): declines. agy reports no window length; its cadence would be a guess from a label.
  reportsUsageWindows: false,
  capabilities: {
    fork: { state: 'no', note: 'no confirmed fork flag' },
    deleteSessions: 'yes',
    moveProject: { state: 'no', note: 'the working directory sits in a protobuf blob' },
    transcriptHandoff: { state: 'yes', note: 'exported to a temporary markdown file first' },
    lineage: { state: 'no', note: 'its parent reference is an undecoded blob' },
    modelList: 'yes',
    endpoint: 'no',
    projectTrust: 'no',
    subagentSessions: { state: 'limited', note: 'nested and readable, but without live spawn or finish status' },
    liveOwners: { state: 'no', note: 'unmeasured for this CLI' },
    stopLiveOwner: { state: 'no', note: 'it reports no live owners, so there is no process to name' },
    liveRebinding: 'no',
    queuedTurn: { state: 'no', note: 'it records no prompt queue, and fires no turn-boundary hooks' },
    contextFill: { state: 'no', note: 'its generation metadata is a protobuf blob with no readable token counts' },
    turnDigest: { state: 'limited', note: 'reads the whole conversation database, so it declines above a size guard; tool names and times are not listed' },
    resumeModel: { state: 'no', note: 'its store holds only a display name for the model, with no mapping to the launch flag' },
    quota: 'yes',
    mcpInject: { state: 'limited', note: 'writes a per-session plugin bundle into the project\'s .agents folder; the connection is measured, but whether agy offers the tools to the model is not yet confirmed' },
    mcpPrune: { state: 'no', note: 'declines; agy has no per-launch channel to hide the servers it loads itself' },
    mcpReload: { state: 'no', note: 'declines; a session of this CLI has no channel to add or drop servers while it runs' },
    review: { state: 'no', note: 'a review runs on a pipe, and agy has no pipe driver here' },
    task: { state: 'no', note: 'a task runs on a pipe, and agy has no pipe driver here' },
    idleMaintenance: { state: 'no', note: 'it needs a pipe, and agy has no pipe driver here' },
    sessionFlow: 'no',
    sessionChanges: 'no',
    usageWindows: { state: 'no', note: 'reports no window length; its cadence would be guessed from a label' },
    resourceDiscovery: 'yes',
    resourceDepth: 'yes',
    resourceWrite: 'yes',
    skillInvoke: { state: 'no', note: 'it names no way to run a skill from its prompt, so a picked skill is inserted as a reference' },
    resourcesFrom: { state: 'no', note: 'it offers its skills to another CLI; it takes none over' },
    planDirSetting: { state: 'no', note: 'writes no plan documents at all' },
    plans: { state: 'no', note: 'keeps no plans store' },
    projectConfig: 'no',
    viewportPaging: 'yes',
  },
  configFields,
  buildLaunch,
  // The first prompt on the command line (#888), appended by the core after everything else on a fresh launch, so the
  // CLI shows its own start-up screens first and sends the prompt after them.
  // agy: `-i` / `--prompt-interactive`, "Run an initial prompt interactively and continue the session". A text that
  // starts with `-` is declined: measured on 1.5.14, `-i --version` reads the value as a flag (it printed the version),
  // and `--prompt-interactive=--version` is refused by agy itself. The renderer then offers it to the user.
  initialPromptArgs: (text) => (/^\s*-/.test(String(text)) ? null : ['-i', String(text)]),
  probe,
  findExecutable,
  listModels,
  _parseModelList: parseModelList,

  // Usage capability (#191, #201, #509). Current agy owns its OAuth in the OS keyring and exposes its
  // quota through the running CLI's loopback service. The collector hands this descriptor only its own
  // live PTY pids; usage.js may start one bounded probe when no cached reading exists. The legacy Gemini
  // OAuth request remains a best-effort fallback, never the primary source.
  usage: {
    live: true,
    fetch: (context) => require('./usage').fetchUsage({ ...context, findExecutable }),
  },

  // The transcript viewer + handoff read the conversation through here (transcriptAccess: 'export'), not
  // off the binary `.db`. `readMessages` takes the file path, so the sessionId is resolved to its `.db`
  // via the file store's own suffix match (the same map resume uses).
  // A subagent row's id names its root too (#739), so the conversation id is taken out of it first.
  readMessages: (sessionId, opts) => {
    const ref = store.liveRefFor(parser.conversationIdOf(sessionId));
    return ref ? parser.readMessages(ref, opts) : [];
  },

  // the dual-mode seam, file side (backends/file-store.js)
  discoverSessions: store.discoverSessions,
  parseSession: parser.parseSession,
  parseSessionIncremental: parser.parseSessionIncremental,
  PARSER_SCHEMA_VERSION: parser.PARSER_SCHEMA_VERSION,
  watchTargets: store.watchTargets,
  deriveState,
  matchLiveSession: store.matchLiveSession,
  liveRefFor: (sessionId) => store.liveRefFor(parser.conversationIdOf(sessionId)),
  liveState,
  // The conversation database appears with the FIRST PROMPT, not at launch — agy behaves like
  // `agy --print` here, measured while working on adoption (docs/ai/driving-the-app.md). Until it
  // exists there is nothing to correlate, so a session sitting at its prompt must not be reported (#512).
  recordAppearsAt: 'first-turn',

  // agy's transcripts are files, so "Delete this project's sessions" can hand them over; the guard keeps
  // a delete inside the store it belongs to. No `rewriteProjectPath`: the cwd is embedded in a protobuf
  // blob (a length-delimited `file://` URI), and rewriting it to a different-length path in place would
  // corrupt the DB — so agy declares none, the honest answer (like Hermes), and the project manager shows
  // that rather than offering a remap that cannot work.
  deleteSessions: (filePaths) => deleteTranscripts(filePaths, conversationsRoot()),

  conversationsRoot,
  setRoot,
};
