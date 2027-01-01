// backends/codex/index.js — the Codex backend descriptor (Axis B: its own binary, own store, own format).
//
// Recon: docs/plans/multi_llm/research/codex-cli-recon.md (live install v0.142.2). Smoke-tested in our node-pty/
// ConPTY stack (T-0.1 = GO): the interactive TUI renders and takes raw-ANSI keystrokes, and
// `codex resume` finds the TTY. Two things that bite on Windows:
//   - spawn via CLEAN ARGV (spawnMode 'argv'), not a shell-quoted string — shell quoting mangles it.
//   - a fresh cwd shows a one-time "Do you trust this directory?" prompt before the main TUI. That is
//     an interactive gate, not a hang; the user answers it in the terminal tab.
//
// Store: (CODEX_HOME || ~/.codex)/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl — date-bucketed, so
// discovery RECURSES and the live watcher must survive midnight rollover (T-4.8). Project grouping keys
// off session_meta.cwd (central derive-project-path), never the date directory.
//
// Auth: OPENAI_API_KEY / CODEX_API_KEY as `$VAR`, resolved at spawn. We NEVER read ~/.codex/auth.json.
'use strict';

const os = require('os');
const path = require('path');

const appToolTexts = require('../app-tool-texts');
const parser = require('./parser');
const trust = require('./trust');
const resources = require('./resources');
const plugins = require('./plugins');
const resumeModel = require('./resume-model');
const { resumedPermissions } = require('./resumed-permissions');
const mcpInject = require('./mcp-inject');
const { createFileStore, findOnPath } = require('../file-store');
const { rewriteTranscript, codexLine } = require('../rewrite-cwd');
const { deleteTranscripts } = require('../delete-sessions');
const { deriveState, deriveStateFromFileTail, deriveStateFromFileTailGated } = require('./state');
const { changelogSource } = require('./changelog');

// CODEX_HOME overrides the whole dir; default ~/.codex. Resolved lazily so an env change (or a test)
// is honoured, and overridable via setHome().
let _home = null;

// SWITCHBOARD_STORE_CODEX comes FIRST, and leaving it out is what let an isolated run read the user's
// real home (#241). It names the sessions dir; the home is its parent — the same resolution `trust.js`
// already used for the file it writes. This one is read by `listResources`, so without it a demo instance
// listed the user's real `config.toml`, `AGENTS.md` and plugins, and offered to open them.
//
// `_home` still wins: that is the explicit answer a test or main.js set on purpose.
function codexHome() {
  if (_home) return _home;
  const store = process.env.SWITCHBOARD_STORE_CODEX;
  if (store) return path.dirname(store);
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function setHome(dir) {
  _home = dir || null;
}

function sessionsRoot() {
  // SWITCHBOARD_STORE_CODEX points our scan at an isolated store (demo/sandbox) — see
  // scripts/demo-start.js. It names the sessions dir directly, unlike CODEX_HOME (the CLI's own home).
  return process.env.SWITCHBOARD_STORE_CODEX || path.join(codexHome(), 'sessions');
}

// Where the CLI ITSELF writes (#241). The store override moves our scan, not Codex' own store — so an
// isolated instance has to hand the CLI a matching CODEX_HOME, which is the PARENT of the sessions dir
// (Codex keeps sessions/, session_index.jsonl, config.toml and auth.json side by side under it).
// Null unless isolated: a normal launch must not carry a CODEX_HOME the user never set.
function cliHomeEnv() {
  const store = process.env.SWITCHBOARD_STORE_CODEX;
  if (!store) return null;
  return { CODEX_HOME: path.dirname(store) };
}

// Codex's own launch options (00 §4a) — NOT interchangeable with Claude's (a permission mode means
// nothing here). Drives the generated Configure dialog + the per-backend Launch-defaults panel.
// Codex' own launch options — taken from its real `--help` (#160).
//
// Deliberately NOT here: `-C/--cd` (we own the working directory), `--print`-style non-interactive
// subcommands, and `--dangerously-bypass-approvals-and-sandbox`, whose own help calls it "EXTREMELY
// DANGEROUS… intended solely for environments that are externally sandboxed". `sandbox:
// danger-full-access` already lets a user turn the sandbox off deliberately; a one-click toggle that
// removes approvals AND the sandbox at once is a different thing, and Switchboard is not that place.
const configFields = [
  { id: 'model', label: 'Model', type: 'text', default: '', modelDiscovery: true,
    description: 'Model the agent should use; empty uses Codex\' own default.' },
  // #878. Sent as the config override `model_reasoning_effort` (Codex has no flag for it). The catalog lists the
  // levels each model takes (`./models.js`), and the form narrows to those (`choicesPerModel`). Measured: a level
  // the model does not list is not refused — `ultra` on a model whose highest is `max` ran the turn.
  // `none` and `minimal` are left out: the binary knows the words, but no model in the measured catalog (bundled or
  // refreshed) listed either, so offering them would offer a level nothing takes. Add them when a model lists them.
  //
  // `persistent` (#948) is a way of working, not a deeper level: the model gets a time budget of 24 hours for a turn
  // and is told to go on until more work changes little (docs/backend-formats.md, "The level `persistent`"). The two
  // bounded turns measured ended by themselves and a Stop ended an open one, so a session may have it. Two limits come with it:
  //   - `choicesIfListed`: offered only for a chosen model whose list names it, never for an empty or hand-typed one,
  //     because Codex does not refuse it on another model.
  //   - `choicesNotForRuns`: a review or task has a cap of minutes and would be cut off, so it never takes the level.
  { id: 'effort', label: 'Reasoning effort', type: 'select',
    choices: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    choiceLabels: { '': 'Codex\' default', xhigh: 'Extra high', persistent: 'Persistent' },
    default: '', choicesPerModel: 'model', choicesIfListed: ['persistent'], choicesNotForRuns: ['persistent'],
    description: 'How hard the model reasons before it answers.',
    more: 'Only the levels the chosen model takes are offered. Empty uses Codex\' own setting (config.toml, else the model\'s default). Persistent is offered only once a model that lists it is chosen: Codex then keeps working on its own and can hold one turn open for hours, which uses more of your limits. Stop ends it. Reviews and tasks do not take Persistent and run on Codex\' own setting instead.' },
  // #617 — the CLI dropped `untrusted` and `on-failure`. Measured against codex-cli 0.153.2 and 0.154.0:
  // `-a, --ask-for-approval` lists on-request and never and nothing else, so a session launched with
  // either of the old values dies at spawn ("invalid value 'untrusted' for --ask-for-approval", exit 2).
  //
  // `retiredChoices` is how the backend says what a value stored before that becomes. WHY `on-request`
  // and not `never`: `on-request` is the strictest policy the CLI still has, and `untrusted` was stricter
  // than that — so this LOOSENS what the user asked for, and there is no rewrite here that does not.
  // It is chosen because the alternative is a session that cannot start at all. The rewrite is applied
  // once, to the stored blob, in `src/app/settings.js` — never as a fallback at launch.
  { id: 'approvalMode', label: 'Approval', type: 'select',
    choices: ['on-request', 'never'], default: 'on-request',
    retiredChoices: { 'untrusted': 'on-request', 'on-failure': 'on-request' },
    description: 'When Codex asks before running a command.' },
  { id: 'sandbox', label: 'Sandbox', type: 'select',
    choices: ['read-only', 'workspace-write', 'danger-full-access'], default: 'workspace-write',
    description: 'What model-generated commands may touch.' },
  { id: 'profile', label: 'Codex config profile', type: 'text', default: '',
    description: 'The name of one of Codex\' own profiles; not a Switchboard template.',
    more: 'Codex layers the file NAME.config.toml from its home folder (CODEX_HOME) over its base config.' },
  { id: 'search', label: 'Web search', type: 'toggle', default: false,
    description: 'Give the model Codex\' native web-search tool (no per-call approval).' },
  { id: 'oss', label: 'Local (open-source) provider', type: 'toggle', default: false,
    description: 'Run against a local model instead of the hosted one.' },
  { id: 'localProvider', label: 'Local provider', type: 'select',
    choices: ['', 'lmstudio', 'ollama'], choiceLabels: { '': 'Codex decides' }, default: '',
    description: 'Which local runtime to use; only applies with the local provider above.' },
  { id: 'addDirs', label: 'Additional directories', type: 'text', default: '',
    description: 'Comma-separated extra directories Codex may write to, alongside the project.' },
  // `notesOnValue`: the forms ask `optionNotes` about what is typed here (#925), because Codex 0.175+ refuses to
  // start on a key outside its legacy table.
  { id: 'configOverrides', label: 'Config overrides', type: 'text', default: '', notesOnValue: true,
    description: 'Extra Codex -c key=value overrides, comma-separated.',
    more: 'Example: plan_mode_reasoning_effort=high. Dotted paths address nested values. '
      + 'Codex 0.175 and later take only its older configuration keys through -c and will not start on any other; '
      + 'set such a key in config.toml instead. Codex (GUI) does not use this field.' },
  { id: 'diffTool', label: 'Offer the diff tool', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.diffTool({ via: 'a per-session MCP server passed to Codex with `-c`', approval: 'Codex\' own approval prompt still runs', announced: true }) },
  { id: 'discoveryTools', label: 'Offer the session discovery tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.discoveryTools({ via: 'the same per-session MCP server as the diff tool', approval: 'Codex\' own approval prompt still runs' }) },
  // Spec 39 via #808 (E13 b): the `review` group over the same per-session `-c` row. Handle and poll, so Codex'
  // tool-call timeout (measured, spec 41 P3) never meets a long call: `startReview` answers an id at once.
  { id: 'reviewTools', label: 'Offer the review tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.reviewTools({ approval: 'Codex\' own approval prompt still runs' }) },
  { id: 'taskTools', label: 'Offer the task tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.taskTools({ approval: 'Codex\' own approval prompt still runs' }) },
  { id: 'browserTools', label: 'Offer the browser tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.browserTools({ approval: 'Codex\' own approval prompt still runs' }) },
  { id: 'sshTools', label: 'Offer the SSH tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.sshTools({ approval: 'Codex\' own approval prompt still runs' }) },
  { id: 'contextTools', label: 'Offer the context tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.contextTools({ approval: 'Codex\' own approval prompt still runs' }) },
  { id: 'docsTools', label: 'Offer the documentation tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.docsTools({ approval: 'Codex\' own approval prompt still runs' }) },
];

/**
 * Build the Codex launch. Returns CLEAN ARGV (spawnMode 'argv') — the recon warns Codex is happiest
 * with execFile-style argv and Windows shell quoting mangles it.
 *   new:    `codex`                      (interactive TUI; -C/--cd sets the root)
 *   resume: `codex resume <sessionId>`   (binary-bound, §5.11 — no cross-binary resume)
 */
/** A comma-separated text field -> a list. Empty entries are dropped, not passed as empty flags. */
function splitList(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

function buildLaunch({ cwd, resume, sessionId, forkFrom, options, startedAs } = {}) {
  const opts = resumedPermissions(options, { resume, startedAs });
  const args = [];
  const fork = forkFrom != null ? forkFrom : opts.forkFrom;

  if (fork) {
    args.push('fork', String(fork));
  } else if (resume && sessionId) {
    args.push('resume', String(sessionId));
  }

  if (opts.model) args.push('-m', String(opts.model));
  if (opts.effort) args.push('-c', `model_reasoning_effort=${opts.effort}`);
  if (opts.approvalMode) args.push('-a', String(opts.approvalMode));
  if (opts.sandbox) args.push('-s', String(opts.sandbox));
  if (opts.profile) args.push('--profile', String(opts.profile));
  if (opts.search) args.push('--search');
  if (opts.oss) args.push('--oss');
  if (opts.localProvider) args.push('--local-provider', String(opts.localProvider));
  // Repeatable flags: one occurrence per value. Splitting on the comma is what makes a single text box
  // able to express a list — the same shape Claude's `addDirs` already uses.
  for (const dir of splitList(opts.addDirs)) args.push('--add-dir', dir);
  for (const kv of splitList(opts.configOverrides)) args.push('-c', kv);

  // Auth as $VAR refs only — resolved at spawn by env-refs, dropped if unset. Never read auth.json.
  const env = {
    OPENAI_API_KEY: '$OPENAI_API_KEY',
    CODEX_API_KEY: '$CODEX_API_KEY',
  };

  return { command: 'codex', args, env, cwd, spawnMode: 'argv' };
}

/** Is codex actually installed? (npm ships it as a .cmd shim on Windows — that counts.) */
function findExecutable() {
  return findOnPath('codex');
}

/**
 * { ok, reason }. Without this, an enabled-but-not-installed Codex is offered in the picker and the
 * launch drops a raw `'codex' is not recognized...` into the tab — the exact failure the availability
 * gate exists to prevent (D15), which had been implemented for Hermes and Pi but not here.
 */
function probe() {
  const exe = findExecutable();
  if (!exe) {
    return {
      ok: false,
      reason: 'The codex executable was not found. Install Codex (npm i -g @openai/codex), or add it to PATH.',
    };
  }
  return { ok: true, exe };
}

// --- The file-store seam (discovery, watching, and the two identity hooks) ---
//
// Codex has no `--session-id`: it names its rollout with an id IT generates, so the id we launched under
// is not the id Codex records. Pairing the two, watching the date-bucketed tree, and enumerating it are
// not Codex problems — they are FILE-STORE problems, and backends/file-store.js owns them (#156). What is
// Codex' own: where the store is, what a rollout is called, and how a filename names a session.
const store = createFileStore({
  root: sessionsRoot,
  matches: (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
  parseSession: parser.parseSession,
  // `rollout-<ISO>-<uuid>.jsonl`
  refSuffix: (sessionId) => `-${sessionId}.jsonl`,
  // The rollout name carries the session's start time — a birth estimate that costs no stat (#209). It has
  // NO timezone marker, so this reading can be a whole UTC offset out; file-store only ever uses it to
  // reject what is old by a 24 h margin, which absorbs that, and stats every survivor as before.
  birthHint: (name) => {
    const m = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/.exec(name);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
  },
  // A terminal left at its prompt has no rollout yet, and one a pipe-driven session starts beside it in the same folder must
  // not pass for it (#734). A terminal's own never carries the marker: a resume is found by its id, a fork drops it.
  startedHere: (row) => !row.transport,
});

/** Busy/idle for a live session, from the store record `matchLiveSession` returned.
 *  Signature-gated (#283): the rollout tail is re-read only when the file actually moved. */
function liveState(ref) {
  return deriveStateFromFileTailGated(ref);
}

// Where a scaffolded kind's first file goes when its directory is not there yet (#708), from the
// store-override-resolved home (`./resources.js`).
const codexDirFor = resources.createDirFor({ codexHome });

module.exports = {
  id: 'codex',
  // #936: declined, nothing measured.
  programStatus: null,
  // One app-server per CODEX_HOME serves every resumed TUI, and a second process keeps it up to date (#759). The first TUI starts both, so they are
  // in that session's job, and its Stop must not take them from the others (#986, both command lines measured on 0.179.0).
  // Each part of this pattern matches in one way only: two ways per option double the time with every option (#1006).
  isSharedHelper: (commandLine) => /^(?:"[^"]*codex(?:\.exe)?"|\S*codex(?:\.exe)?)\s+(?:(?:-c|--config)[\s=](?:"(?:\\[^]|[^"\\])*"|[^\s"]\S*)\s+)*app-server\s+(?:daemon\s+pid-update-loop\b|[^"]*--managed-daemon\b)/i.test(commandLine),
  // #878: the account's model catalog with the reasoning levels per model (`./models.js`).
  // The home variable comes along, so an isolated instance neither asks nor writes the real one.
  listModels: () => require('./models').listModels({ env: { ...process.env, ...(cliHomeEnv() || {}) } }),
  // #925: notes about a value typed into a field that declares `notesOnValue` — sentences for the form, `[]` when
  // there is nothing to say. Codex 0.175+ refuses to start on a `-c` key outside its legacy table (`./config-keys.js`).
  optionNotes(fieldId, value) {
    if (fieldId !== 'configOverrides') return [];
    return require('./config-keys').refusedOverrides(value, splitList).map(({ key }) =>
      `Codex 0.175 and later refuse "${key}" through -c and will not start; set it in config.toml instead.`);
  },
  // Where this CLI publishes what changed (#528). The core knows none of these pages; it asks each
  // backend, and a backend without a public changelog simply declares nothing.
  changelogSource,
  cliHomeEnv,
  prepareIsolatedHome: null,   // #938: declined, only Claude has the setting
  label: 'Codex',
  description: "OpenAI's terminal coding agent.",   // shown in the Backends settings list (#212)
  tier: 1,
  axis: 'B',
  status: 'ready',
  monogram: 'Cx',
  colour: 'codex',
  // MEASURED, not read off its keymap: Codex ignores ESC[5~/ESC[6~ at its prompt, and it runs on the
  // NORMAL buffer, so xterm holds the session history. The bare keys therefore page that history here.
  pageKeyTarget: 'viewport',
  // MEASURED against cli 0.151.0 in a real pty, typing either side of the candidate: Codex ignores the
  // kitty protocol's CSI 13;2u AND a bare LF (both leave the cursor where it was), and inserts a newline
  // on ESC CR. Sending Claude's sequence here made Shift+Enter a dead key for the whole CLI (#493).
  newlineKeySequence: '\x1b\r',
  // Codex added a native `codex fork <session-id>` command. The backend owns that argv shape so the core
  // can offer the generic Fork action without learning Codex subcommands.
  supportsFork: true,
  supportsSubagents: false,   // no subagent concept (#230)
  // Lineage (#193, re-measured for #229): a forked rollout DOES carry its origin. `codex fork` stamps
  // `forked_from_id` in the header, and it names the immediate parent rather than the root of the chain,
  // so a fork of a fork folds one level at a time. That is a link Codex states itself, hence the hard
  // kind. What it still records no link for: a `/clear` starts a rollout with no back-ref, and
  // `compacted` is a per-message state, not a parent. The reader decides WHERE that stamp counts — a
  // spawned subagent thread carries the same field, naming its spawner, and the parser refuses it there
  // (#492) — so by the time a row reaches this hook, `lineageParentRef` is only ever a user's fork.
  resolveLineage: (row) => (row && row.lineageParentRef ? { lineageParentId: row.lineageParentRef, lineageKind: 'fork' } : null),
  // A session's opening slash command (#229): Codex records a `/clear` as a NEW rollout rather than as a
  // message in the old one, so there is no command line to mistake for a prompt here. Declines until a
  // real transcript shows one.
  openedWithCommand: () => null,
  // The context window (#620): Codex reports it itself with every token_count, and the reader stores the
  // one reported with the same request as the last input (`contextWindowReported`). The CLI's number wins
  // over any catalog — it read 258 400 for a family a catalog lists at 272 000.
  compactionPoint: () => null,   // #957: no launch option of this CLI fixes a compaction size
  contextWindow: (row) => {
    const w = row && Number(row.contextWindowReported);
    return w > 0 ? { windowTokens: w, source: 'cli' } : null;
  },
  // The launch option a resume should carry (#754) — see Claude's `resumeLaunchOptions` for the contract
  // (asked once, on one session's resume only). Codex does not restore the model itself, so the last
  // `turn_context.model` of the rollout tail is handed back as `-m` — see ./resume-model.js, which also checks it
  // against the model catalog in the Codex home (`ctx.env.CODEX_HOME`, else `codexHome()`).
  resumeLaunchOptions: (row, ctx) => resumeModel.resumeLaunchOptions(row, ctx, codexHome),
  // The recent turns as neutral messages (#507): one bounded tail read of the rollout, see ./turn-digest.js.
  readTurnDigest: (row, opts) => (row ? require('./turn-digest').readTurnDigest(row.filePath || null, opts) : null),
  // A file backend's transcript IS the file on the row (#211) — nothing to reconstruct.
  transcriptPathFor: (row) => (row && row.filePath) || null,
  // Codex keeps no plans store (#227).
  plansDir: () => null,
  // Codex's per-project instruction file is AGENTS.md (#227). It used to be read under Claude's branch in
  // the core, so a Codex project's own file was attributed to Claude; now Codex declares it.
  listResources: resources.createListResources({ codexHome }),
  // #964: what of all that reaches a session's context, when, and up to which size. See `./context-files.js`.
  contextFiles: require('./context-files').createContextFiles({
    codexHome,
    // The folder whose `.agents/skills` every project shares. In an isolated run it is the folder above the isolated home, so
    // the user's real one is not read (#241).
    userHome: () => (process.env.SWITCHBOARD_STORE_CODEX ? path.dirname(codexHome()) : os.homedir()),
    listResources: resources.createListResources({ codexHome }),
    expandResource: resources.expandResource,
    isTrusted: (folder) => trust.get(folder) === true,
  }),
  // #803: every plugin `config.toml` names, switched on or not, with its state (`./plugins.js`).
  listPlugins: () => ({ ok: true, plugins: plugins.listInstalledPlugins(codexHome()) }),
  // #803: no app source of Codex's has been measured; declining is the honest answer.
  listApps: null,
  // What another backend may take over from this one (#632): its own skills directory. Plugin skills stay
  // out (E5, later), and the listing names no commands, so there is no command dialect to declare.
  sharedResources: { sources: ['skills-directory'], commandDialect: null },
  expandResource: resources.expandResource,   // one level into a listed directory (#440)
  // Codex keeps its config in TOML and its prompts in markdown (#441). Nothing executable.
  resourceEditing: { extensions: ['.md', '.markdown', '.toml', '.json'] },
  // Codex keeps skills as directories and rules as flat markdown (#441).
  resourceScaffolds: [
    { kind: 'skill', layout: 'dir', entryFile: 'SKILL.md', sources: ['skills-directory'],
      dirFor: (q) => codexDirFor({ ...q, kind: 'skill' }),
      template: (name) => `---
name: ${name}
description: 
---

` },
    { kind: 'rule', layout: 'file', ext: '.md', sources: ['rules-directory', 'project-rules'],
      dirFor: (q) => codexDirFor({ ...q, kind: 'rule' }),
      template: (name) => `# ${name}

` },
  ],
  memorySources: (scope) => {
    if (!scope || !scope.projectPath) return [];
    const short = require('../../session/derive-project-path').projectShortName(scope.projectPath);
    return [{ kind: 'file', path: path.join(scope.projectPath, 'AGENTS.md'), displayPath: short + '/', source: 'project' }];
  },
  transcriptAccess: 'file',   // rollout JSONL on disk
  // Per-spawn MCP injection (spec 34): `-c mcp_servers.<name>.*` overrides plus an env token, no file
  // written. Codex reads its servers over HTTP only here. See `./mcp-inject.js`.
  providesMcpInjection: true,
  acceptsMcpTransports: ['http', 'stdio'],
  buildMcpInjection: mcpInject.buildMcpInjection,
  releaseMcpInjection: mcpInject.releaseMcpInjection,
  // #912: a message from the app into a running terminal session. Its driver has a queue of the app's own instead.
  messageRunningSession: (message) => require('./queue-message').queueMessage(message),
  // Per-spawn MCP prune (spec 36): declines for now; no `buildMcpPrune` until a step wires one.
  providesMcpPrune: false,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  mcpReload: () => null,
  // Not a review target (spec 39): a review runs on a pipe, so it would be `../codex-native`'s to answer.
  reviewProfile: () => null,
  // Not a task target (spec 41 E4): a task runs on a pipe, so it would be `../codex-native`'s to answer.
  taskProfile: () => null,
  // No idle maintenance (spec 45 E2): a terminal has no way in that cannot race the composer.
  idleMaintenance: () => null,
  // The session's flow (spec 46, #826): the rollout is the row's `filePath`, so the cheap half touches no disk. The
  // reader is required on first use, never at load. Both halves take their capabilities from `flow-capabilities.js`, so
  // they cannot disagree. One instruction block (Codex names no AGENTS.md file separately); one lane (spec 46, T14).
  sessionFlow: (row) => {
    const hook = require('../flow-hook');
    const answer = require('./flow-capabilities');
    const out = hook.singleFileFlowAnswer(row, row && row.filePath, { capabilities: answer.CAPABILITIES, limitations: answer.LIMITATIONS });
    // A subagent's rollout is a file of its own that the session cache does not hold, so the worker looks for it: the source
    // names the rollout's folder (a string join, no fs call here) and the reader scans from there (spec 46, O2).
    if (out && out.sources.length) out.sources.push({ sourceId: 'agents', role: 'rollout-scan', laneHint: 'agents', file: path.dirname(row.filePath) });
    return out;
  },
  readSessionFlow: (sources, opts) => require('./flow-reader').readSessionFlow(sources, opts),
  // External MCP servers (spec 36): stdio (with `cwd`) and http, as `-c` overrides.
  externalMcpTakes: { transports: ['stdio', 'http'], cwd: true },
  // The capability matrix's answers for Codex (#439) — declared, not derived from hook presence; see
  // `src/backends/capabilities.js` for why, and for the catalog these ids come from.
  // Spec 47 (#870): `limited`, read from the rollout by the parser (`./change-events.js`): edits from apply-patch text only,
  // commits and pushes from one-command scripts only.
  reportsChanges: true,
  // The parser reports the session's text per turn into `row.searchTurns` (#951, `../turn-text.js`).
  reportsTurns: true,
  // What to keep of the search text from before #951 where only that is left (the transcript is gone).
  keepOldSearchText: (text) => require('./turn-digest').dropPrinted(text),
  // Spec 48 (#877): measured (T1) `cached_input_tokens` is a subset of `input_tokens`. The parser writes no `costStatus`.
  cacheAccounting: 'included',
  costSettled: () => false,
  // Spec 48 V11 (#883): each window bucket carries `resetsAt` and `windowMinutes` (usage.js).
  reportsUsageWindows: true,
  capabilities: {
    fork: { state: 'limited', note: 'only after its first reply — Codex names its own sessions' },
    deleteSessions: 'yes',
    moveProject: 'yes',
    transcriptHandoff: 'yes',
    lineage: { state: 'limited', note: 'only a forked session names its parent' },
    modelList: 'yes',
    endpoint: 'no',
    projectTrust: 'yes',
    subagentSessions: 'no',
    liveOwners: { state: 'no', note: 'unmeasured for this CLI' },
    stopLiveOwner: { state: 'no', note: 'it reports no live owners, so there is no process to name' },
    liveRebinding: 'no',
    queuedTurn: { state: 'no', note: 'it records no prompt queue, and fires no turn-boundary hooks' },
    quota: { state: 'limited', note: 'read from the last rollout, so only as fresh as the last turn' },
    contextFill: 'yes',
    resumeModel: 'yes',
    turnDigest: 'yes',
    mcpInject: { state: 'yes', note: 'passes a per-session server with -c overrides and an env token; a real Codex lists the server and calls its tools' },
    mcpPrune: { state: 'no', note: 'declines; Codex hides a server only by its name, and Switchboard does not read Codex\'s config to learn them' },
    mcpReload: { state: 'no', note: 'declines; a session of this CLI has no channel to add or drop servers while it runs' },
    review: { state: 'no', note: 'a review runs on a pipe; Codex\' pipe driver is Codex (GUI)' },
    task: { state: 'no', note: 'a task runs on a pipe; Codex\' pipe driver is Codex (GUI)' },
    idleMaintenance: { state: 'no', note: 'it needs a pipe; Codex (GUI) does it' },
    sessionFlow: { state: 'limited', note: 'one lane with steps, an AGENTS.md block (not per file), context checkpoints, compactions and permission changes; one lane per spawned subagent, found by scanning later rollouts; risk marks are a built-in pattern list on the shell calls (heuristic) plus escalation requests and a policy without a sandbox, and the only approval read is the guardian\'s verdict on an escalated call (spec 46)' },
    usageWindows: { state: 'limited', note: 'read from the last rollout, so only as fresh as the last turn' },
    restoreFiles: { state: 'no', note: 'Codex can cut the conversation back, but does not put files back' },
    sessionChanges: { state: 'limited', note: 'edits only from apply-patch text (shell writes are not attributed); a script that catches a failed patch itself still reports success; commits and pushes only from a script or call holding exactly one command, and only the first when that command runs in a loop' },
    resourceDiscovery: 'yes',
    contextFiles: { state: 'limited', note: 'what it tells the model about its custom agents is not documented, so they count nothing' },
    resourceDepth: 'yes',
    resourceWrite: 'yes',
    skillInvoke: { state: 'no', note: 'it lists skills but its command palette does not offer them' },
    resourcesFrom: { state: 'no', note: 'it offers its skills to another CLI; it takes none over' },
    planDirSetting: { state: 'no', note: 'writes no plan documents at all yet' },
    plans: { state: 'no', note: 'keeps no plans store' },
    projectConfig: 'no',
    viewportPaging: 'yes',
  },
  configFields,
  buildLaunch,
  // The first prompt on the command line (#888), appended by the core after everything else on a fresh launch, so the
  // CLI shows its own start-up screens first and sends the prompt after them.
  // Codex: `codex [OPTIONS] [PROMPT]`, "Optional user prompt to start the session" (interactive). Behind `--`, so a text
  // that starts with `-` (frontmatter, a list) or is one word naming a subcommand (`review`, `login`) stays a prompt:
  // measured on 0.171.0, `codex -- --version` starts the session with `--version` as its prompt.
  initialPromptArgs: (text) => ['--', String(text)],
  probe,
  findExecutable,

  // Usage capability (#191). `live: false` — Codex writes its rate limits into every rollout, so the
  // figure costs a file read and no network call, but it is only as fresh as the last Codex turn. The
  // renderer dims it and shows `observedAt`; presenting it as current would be a lie the bar tells.
  usage: {
    live: false,
    fetch: () => require('./usage').fetchUsage(sessionsRoot()),
  },

  // the dual-mode seam, file side (backends/file-store.js)
  discoverSessions: store.discoverSessions,
  parseSession: parser.parseSession,
  parseSessionIncremental: parser.parseSessionIncremental,
  PARSER_SCHEMA_VERSION: parser.PARSER_SCHEMA_VERSION,
  watchTargets: store.watchTargets,
  deriveState,
  deriveStateFromFileTail,
  matchLiveSession: store.matchLiveSession,
  liveRefFor: store.liveRefFor,
  liveState,
  // The rollout file appears WITH the first turn, not with the spawn (#512): of 29 rollouts on one
  // machine, none carries a `session_meta` header without a `task_started` beside it. A session left
  // sitting at its prompt therefore has nothing to pair with, and the app must not report that as a
  // backend that cannot see it.
  recordAppearsAt: 'first-turn',

  // Codex has its OWN trust gate — "Do you trust this directory?" on a fresh cwd — and it remembers the
  // answer in its config.toml, not in Claude's config (#171). Ticking "Trusted" in the project manager
  // used to write Claude's file and nothing else, so the column said trusted and Codex asked anyway.
  projectTrust: { get: trust.get, getMany: trust.getMany, set: trust.set },

  // Codex writes its cwd ONCE, in the session_meta header. A remap that only rewrote Claude's
  // transcripts left Codex' sessions behind at the old path, as a phantom project.
  rewriteProjectPath: (filePath, oldPath, newPath) =>
    rewriteTranscript(filePath, oldPath, newPath, codexLine),

  // "Delete this project's sessions" used to mean Claude's, and only Claude's — a project's rollouts
  // survived it and reappeared the day the project was unhidden. Codex' transcripts are files, so they
  // can be handed over; the guard keeps a delete inside the store it belongs to.
  deleteSessions: (filePaths) => deleteTranscripts(filePaths, sessionsRoot()),

  setHome,
  sessionsRoot,
};
