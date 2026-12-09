// backends/pi/index.js — the Pi backend descriptor (Axis B: own binary, own store, own format).
//
// Recon on a REAL install: docs/plans/multi_llm/research/pi-format.md. Smoke-tested in a pty (T-6.0 = GO): the TUI
// paints in ~50ms, takes keystrokes, and then goes completely quiet — the cmux flicker loop (#3831) did
// not reproduce.
//
// Store: (PI_CODING_AGENT_SESSION_DIR || ~/.pi/agent/sessions)/<cwd-encoded>/<ISO>_<uuid>.jsonl — one
// file per session, so this is the FILE mode of the discovery seam, exactly the path Codex proved. The
// folder name encodes the cwd, but the session header carries it verbatim; we read it there and never
// parse the folder.
//
// Auth: Pi is multi-provider (it switched anthropic -> openai-codex mid-session in the recon). Keys are
// injected as `$VAR` refs, resolved at spawn, dropped when unset. Gotcha: a prior `pi /login` stores
// OAuth credentials that take PRIORITY over env vars, so an injected key can be silently shadowed.
//
// Windows: `pi` installs as an npm `.cmd` shim, so argv mode falls back to the shell (D3) — declared
// anyway, since resolveArgvExecutable() decides per machine.
'use strict';

const os = require('os');
const path = require('path');

const fs = require('fs');
const { execFile, execFileSync } = require('child_process');

const parser = require('./parser');
const trust = require('./trust');
const liveBinding = require('./live-binding');
const promptTemplates = require('./prompt-templates');
const sessionResources = require('./session-resources');
const mcpInject = require('./mcp-inject');
const turnQueue = require('./turn-queue');
const transcriptView = require('./transcript-view');
const resources = require('./resources');
const { createFileStore, findOnPath } = require('../file-store');
const { PROBE_STDIO, closeStdin, cliComplaint } = require('../cli-probe');
const { rewriteTranscript, piLine } = require('../rewrite-cwd');
const { deleteTranscripts } = require('../delete-sessions');
const { deriveState, deriveStateFromFileTail, deriveStateFromFileTailGated } = require('./state');
const { changelogSource } = require('./changelog');
const modelWindows = require('./model-windows');
const resumeModel = require('./resume-model');
// How to start Pi without a shell — shared with the runtime-driven backend (#568), so it is not a key here.
const { piExecCommand } = require('./exec-command');

// A Pi transcript's filename, from the module that also reads a session id out of one (#530). One pattern,
// not two that agree until somebody edits one of them — the rationale is over there with it.
const { PI_TRANSCRIPT_NAME } = turnQueue;


let _root = null;

/**
 * The sessions root. `PI_CODING_AGENT_SESSION_DIR` overrides it — read from OUR env, which is not the
 * user's shell env; a per-invocation `--session-dir` is undiscoverable and simply cannot be tracked.
 */
function sessionsRoot() {
  if (_root) return _root;
  // SWITCHBOARD_STORE_PI isolates our scan (demo/sandbox — scripts/demo-start.js); it names the
  // sessions dir directly, ahead of the CLI's own PI_CODING_AGENT_SESSION_DIR.
  return process.env.SWITCHBOARD_STORE_PI
    || process.env.PI_CODING_AGENT_SESSION_DIR
    || path.join(os.homedir(), '.pi', 'agent', 'sessions');
}

function setRoot(dir) {
  _root = dir || null;
}

// Where the CLI ITSELF writes (#241/#406). Pi separates the sessions dir from the agent config dir, so
// an isolated launch gets both: sessions where Switchboard scans, and trust/config beside that store.
// Null unless isolated.
function cliHomeEnv() {
  const store = process.env.SWITCHBOARD_STORE_PI;
  if (!store) return null;
  return { PI_CODING_AGENT_SESSION_DIR: store, ...(trust.cliEnvForStore(store) || {}) };
}

// Pi's own launch options (§4a) — taken from its real `--help` (#160).
//
// Deliberately NOT here:
//   `--api-key` — it would put a raw key on the COMMAND LINE, where every process listing on the machine
//     can read it. Pi reads its key from the environment; a template's env bundle ($VAR, resolved at
//     spawn, never written to disk) is the route for that, and the only one we will offer.
//   `--mode json`, `--print` — non-interactive modes; this backend runs Pi in a terminal. (`--mode rpc` is the
//     transport of the separate runtime-driven backend, `../pi-native/`.)
//   `--session-dir`, `--no-session`, `--session*` — they move or suppress the session store we watch.
//   `--extension` — only for the extensions Switchboard generates per spawn (the live binding, the resources
//     extension); arbitrary extension paths remain a future UI design, not a free text argv injection here.
const configFields = [
  { id: 'model', label: 'Model', type: 'text', default: '', modelDiscovery: true,
    description: 'Model pattern or id — supports "provider/id" and an optional ":<thinking>" suffix.' },
  { id: 'provider', label: 'Provider', type: 'text', default: '',
    description: 'Provider name. Empty = Pi\'s own default.' },
  { id: 'thinking', label: 'Thinking level', type: 'select',
    choices: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    choiceLabels: { '': 'Pi\'s default' },
    default: '',
    description: 'How hard the model thinks before answering.' },
  { id: 'name', label: 'Session name', type: 'text', default: '',
    description: 'Initial Pi session display name (`--name`).' },
  { id: 'models', label: 'Model cycle list', type: 'text', default: '',
    description: 'Comma-separated model patterns for Pi\'s Ctrl+P cycling (`--models`).' },
  { id: 'tools', label: 'Tools (allowlist)', type: 'text', default: '',
    description: 'Comma-separated tool names to enable. Empty = whatever Pi picks, which since 0.84.4 is its `defaultTools` setting when one is configured.' },
  { id: 'excludeTools', label: 'Tools (denylist)', type: 'text', default: '',
    description: 'Comma-separated tool names to disable. Applies to built-in, extension and custom tools.' },
  { id: 'noTools', label: 'Disable tools', type: 'toggle', default: false,
    description: 'Start Pi with all tools disabled by default (`--no-tools`).' },
  // Applied at the spawn site rather than in `buildLaunch`, because the flag names a directory that has
  // to be WRITTEN first — `appliedBy` says which hook does it, so the guard can check that hook exists
  // and that this backend really reads the option, instead of demanding the core name it (#569).
  { id: 'conventionPrompts', label: 'Handoff and plan commands', type: 'toggle', default: true,
    appliesAt: 'spawn', appliedBy: 'buildPromptTemplates',
    description: 'Offer /handoff and /plan inside the session, carrying this project\'s own document directories. A template of your own with the same name takes precedence over the one Switchboard passes.' },
  // #634: a `subagent` tool, passed per spawn the same way. OFF by default — it lets the model start a
  // second Pi process with its own context and its own bill, on a call nobody typed.
  { id: 'subagentTool', label: 'Subagent tool', type: 'toggle', default: false,
    appliesAt: 'spawn', appliedBy: 'buildSessionResources',
    description: 'Give the session a `subagent` tool that hands one task at a time to an agent defined as a markdown file, run as a separate Pi process with a fresh context. Each run is a second model session with its own cost, shown in the tool result.' },
  { id: 'subagentAgentsDir', label: 'Subagent definitions', type: 'text', default: '',
    appliesAt: 'spawn', appliedBy: 'buildSessionResources', requires: 'subagentTool',
    description: 'Directory holding the agent definitions (`.md` files with `name`, `description` and optional `tools` and `model` in the frontmatter). Empty = Pi\'s own `agents` directory under its agent directory. A relative path is taken from the project.' },
  // #632: take over another backend's skills and commands. ONE source at a time — two
  // would collide by name and nobody could tell which one ran. The choices are the backends that offer
  // something, which only the core can list without naming them here — so the field declares where its
  // choices come from and the core appends one per source to the "None" declared here
  // (`src/app/resource-sources.js`, `projectFields`). Applied through `buildSessionResources`, which reads
  // this key itself (`./session-resources.js`).
  { id: 'resourcesFrom', label: 'Resources from', type: 'select', choices: [''],
    choicesFrom: 'sharedResourceSources',
    choiceLabels: { '': 'None (Pi\'s own)' }, default: '',
    appliesAt: 'spawn', appliedBy: 'buildSessionResources',
    description: 'Also offer the skills and commands you keep for another CLI in this session. Pi\'s own still load, and one of its own wins over a source\'s of the same name. A command\'s inline shell lines run only where its own allowed-tools permit them, as in that CLI. A project\'s own directories are passed only when Pi trusts the project. Its agents come along only while the subagent tool is on, and a tool that has no counterpart in Pi is left out. Its MCP servers come along only while "MCP servers from the source" is on, and its hooks only while "Hooks from the source" is on.',
    // #645: two of the four kinds need a second switch, and both switches are off until somebody turns
    // them on — choosing a source must start neither a model session nor a process nobody asked for
    // (`./session-resources.js`, `declinesSharedResource`). That is deliberate and stays; what is missing
    // is the sentence, which the description above buries and the preview shows only once it is opened.
    // Each entry is a kind this field alone does not deliver: the option that would, and what to say while
    // it is off. The form compares the option's value and prints the note — it learns no option of ours.
    withheld: [
      { requires: 'subagentTool', note: 'The source\'s agents are not passed while the subagent tool is off.' },
      { requires: 'mcpServers', note: 'The source\'s MCP servers are not started while "MCP servers from the source" is off.' },
      { requires: 'sourceHooks', note: 'The source\'s hooks are not run while "Hooks from the source" is off.' },
    ] },
  // #635: run the source's hooks on this session's own lifecycle. OFF by default, and of the three
  // switches on this family it is the one that most obviously must be: a hook is a command line of the
  // user's, run on the user's machine whenever the session reaches a moment, and nobody should acquire
  // that by upgrading. Read by `buildSessionResources` (`./session-resources.js`), like the source itself.
  { id: 'sourceHooks', label: 'Hooks from the source', type: 'toggle', default: false,
    appliesAt: 'spawn', appliedBy: 'buildSessionResources',
    description: 'Run the commands the chosen source has attached to its own lifecycle when this session reaches the matching moment: the session opening, a tool call finishing, and the agent going idle. Only hooks that run a command come along — a hook that answers back, blocks or feeds context in does not, and neither does one whose moment or whose tools have no counterpart in Pi. A project\'s own hooks come along only when Pi trusts the project. Each runs with the session\'s environment and is given up to the timeout the source set for it; nothing waits for it.' },
  // #633: start the source's MCP servers and offer their tools. OFF by default — every server is a process
  // started on the user's behalf, and the setting nobody should acquire by upgrading. Read by
  // `buildSessionResources` (`./session-resources.js`), like the source itself.
  { id: 'mcpServers', label: 'MCP servers from the source', type: 'toggle', default: false,
    appliesAt: 'spawn', appliedBy: 'buildSessionResources',
    description: 'Start the MCP servers the chosen source has configured and offer their tools in this session. Only servers started as a local process (stdio) come along. A project\'s own servers come along only when Pi trusts the project and you approved them in that CLI. In the terminal backend nothing asks before an MCP tool runs, and in the runtime-driven one only while "Ask before commands, file changes and MCP tools" is on.' },
  { id: 'noBuiltinTools', label: 'Disable built-in tools', type: 'toggle', default: false,
    description: 'Disable Pi\'s built-in tools but keep extension/custom tools enabled (`--no-builtin-tools`).' },
  { id: 'approval', label: 'Project trust for this run', type: 'select',
    choices: ['', 'approve', 'no-approve'],
    choiceLabels: { '': 'Use saved trust', approve: 'Trust this run', 'no-approve': 'Do not trust this run' },
    default: '',
    description: 'Override Pi project trust for this launch only.' },
  { id: 'offline', label: 'Offline startup', type: 'toggle', default: false,
    description: 'Disable Pi startup network operations (`--offline`).' },
  { id: 'appendSystemPrompt', label: 'Append to system prompt', type: 'text', default: '',
    description: 'Text (or a file path) appended to Pi\'s system prompt.' },
  // The slash form pairs a LIGHT theme with a DARK one (`solarized-light/solarized-dark`) — Pi reserves the
  // separator for exactly that and refuses a theme name containing it. `light/dark` reads like a keyword
  // and is not one; it happens to work because those are the names of two built-ins.
  { id: 'useTheme', label: 'Interactive theme', type: 'text', default: '',
    description: 'Pi theme for this run. One name, or `light-name/dark-name` to pair one of each. Empty = the theme Pi is configured with.' },
  { id: 'noContextFiles', label: 'Ignore AGENTS.md / CLAUDE.md', type: 'toggle', default: false,
    description: 'Do not load the project\'s context files for this session.' },
  // Spec 35 and 39 via #808 (E13 c): the app's own `discovery` and `review` groups, over the quartet below and Pi's
  // own MCP client. Handle and poll, so the client's 60 s call timeout (measured, spec 41 P6) never meets a long call.
  // pi-native takes both by reference (its fields are Pi's).
  { id: 'discoveryTools', label: 'Offer the session discovery tools', type: 'toggle', default: false, appliesAt: 'spawn',
    description: "Offers read-only discovery tools (list this project's sessions, read the last turns of one, list and read its handoff packets) to the agent through a per-session MCP server named switchboard, registered with Pi's own MCP client (Pi 1.1 or newer). What an agent reads there may come from sessions of ANY backend in the same project, so a conversation of one vendor can reach another vendor's model. It is an offer: the agent has to choose the tool, and nothing is written. In Pi (GUI) each call arrives at the approval gate." },
  { id: 'reviewTools', label: 'Offer the review tools', type: 'toggle', default: false, appliesAt: 'spawn',
    description: "Offers two tools that let this agent ask another backend's agent for a review: startReview and reviewResult. When the agent uses them, Switchboard starts a session of that backend in this folder, as a row in the sidebar under this one, sends it the agent's prompt, and gives the answer back. The prompt and any file of this project that the other agent reads go to that backend's vendor, and the run uses that backend's account and quota. The other agent runs read-only (Claude's plan mode, Pi's approval gate; Switchboard refuses every action it asks about), one review at a time, for at most 10 minutes. Read-only is enforced by those modes, not by a sandbox. It needs Pi 1.1 or newer (Pi's own MCP client). It is an offer: the agent has to choose the tool, and in Pi (GUI) each call arrives at the approval gate." },
  { id: 'taskTools', label: 'Offer the task tools', type: 'toggle', default: false, appliesAt: 'spawn',
    description: "Offers two tools that let this agent hand a task that may change files to another backend's agent: startTask and taskResult. When the agent uses them, Switchboard makes a git worktree of this project on a branch of its own (in Switchboard's data folder, outside the project), starts a session of that backend there, as a row in the sidebar under this one, sends it the agent's prompt, and gives its summary and the branch back. The prompt and any file of this project that the other agent reads go to that backend's vendor, and the run uses that backend's account and quota. Nothing is merged into the project. The other agent starts in a mode that asks before edits and commands (Claude's default mode, Pi's approval gate), and each question waits for you on its row: unanswered after 10 minutes, it is refused and the task ends. The worktree and the questions are what Switchboard asks of that CLI, not a sandbox: its own allow rules can let an edit or a command through without a question, and a path outside the worktree is not blocked. It starts only in a project the target backend already trusts. One task at a time, for at most 30 minutes. It is an offer: the agent has to choose the tool, and in Pi (GUI) each call arrives at the approval gate." },
];

/** Is pi actually installed? */
function findExecutable() {
  return findOnPath('pi');
}

const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;

// How long the model probe may take before it is called a failure (#540). Measured on 0.84.4: 2.5-3.7 s
// across five runs. The same 20 s ceiling agy's carries, for the same reason — this runs on a user opening
// the model field, not on the scan path, and the answer is cached for ten minutes afterwards.
const MODEL_PROBE_TIMEOUT_MS = 20 * 1000;

let _modelCache = null; // { at, search, models }

function parseModelList(output) {
  const lines = String(output || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const models = [];
  for (const line of lines) {
    if (/^provider\s+model\s+/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const provider = parts[0];
    const model = parts[1];
    if (!provider || !model) continue;
    models.push({ id: `${provider}/${model}`, label: `${provider}/${model}` });
  }
  return models;
}

function listModels({ search } = {}) {
  const q = String(search || '').trim();
  const now = Date.now();
  if (_modelCache && _modelCache.search === q && now - _modelCache.at < MODEL_CACHE_TTL_MS) {
    return Promise.resolve({ ok: true, models: _modelCache.models, cached: true });
  }
  return new Promise((resolve) => {
    const launch = piExecCommand();
    const args = [...launch.args, '--list-models'];
    if (q) args.push(q);
    // closeStdin, not a `stdio` option: execFile ignores that one (#532, backends/cli-probe.js).
    closeStdin(execFile(launch.command, args, { encoding: 'utf8', timeout: MODEL_PROBE_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        // NOT `err.message`. execFile's message is "Command failed: <the whole argv>", which for Pi on
        // Windows is an absolute path into node_modules — in a message the user reads (#540, same defect
        // as agy's). What helps is that it took too long and why it might.
        const timedOut = !!(err.killed || err.code === 'ETIMEDOUT');
        resolve({
          ok: false,
          reason: timedOut
            ? `Pi did not answer within ${Math.round(MODEL_PROBE_TIMEOUT_MS / 1000)} seconds. Try again, or type the model id.`
            : (cliComplaint(stderr) || 'Could not list Pi models.'),
        });
        return;
      }
      const models = parseModelList(stdout);
      _modelCache = { at: Date.now(), search: q, models };
      resolve({ ok: true, models, cached: false });
    }));
  });
}

/**
 * What a failed `node --version` PROVES (#546).
 *
 * Only a spawn that could not find the binary is evidence that there is no node on PATH. A timeout, a
 * kill, a permission error, a non-zero exit — those say the question could not be answered, and the two
 * send a user to completely different places: one to install software they already have. Under load this
 * was measured at 12 of 60 calls timing out on a machine with Node 22 installed.
 *
 * Deliberately NOT a match on `ETIMEDOUT`: that names the one failure we happened to observe and asserts
 * absence for every other one, which is the same defect in a smaller shape. Absence is the claim that
 * needs the evidence, so absence is the case that has to be recognised.
 */
function provesNodeIsAbsent(err) {
  return !!(err && err.code === 'ENOENT');
}

/**
 * The version of the node ON PATH (`v22.22.0`), `NODE_ABSENT` when there is provably none, or `null`
 * when the question could not be answered.
 *
 * `null` means "no information" here, the way it does in `claude/live-agents.js` and `readTurnQueue`
 * (#530) — a caller must not turn it into a fact. Output that does not look like a version is the same
 * kind of non-answer: something ran and said something we cannot read, which is not an empty PATH.
 */
const NODE_ABSENT = Symbol('node-absent');

function systemNodeVersion() {
  try {
    const out = execFileSync('node', ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: PROBE_STDIO });
    const v = String(out).trim();
    return /^v?\d+\./.test(v) ? v : null;
  } catch (err) {
    return provesNodeIsAbsent(err) ? NODE_ABSENT : null;
  }
}

/** Is a bash available? Pi shells out to one — on Windows that means Git Bash / WSL / Cygwin. */
function findBash() {
  if (process.platform !== 'win32') return '/bin/sh';   // a POSIX box always has one
  const candidates = [
    process.env.SHELL,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'bash.exe'),   // WSL
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* keep looking */ }
  }
  // Last resort: anything named bash on PATH.
  return findOnPath('bash');
}

// The toolchain probe, cached.
//
// `probe()` rides on `backends.list()`, which is on the SCAN path, and the registry's availability cache
// only holds for 15 seconds — so this shelled out to `node --version` SYNCHRONOUSLY on the main process
// every 15 seconds for the life of the app, blocking the UI for as long as the child took to answer
// (#155). A toolchain does not change under a running app; when it does (someone installs Node while
// Switchboard is open), five minutes is soon enough — and a restart is instant.
const TOOLCHAIN_TTL_MS = 5 * 60 * 1000;
// ...but a cache is for an ANSWER (#546). A probe that could not be answered held Pi's toolchain for the
// full five minutes, so one unlucky exec decided the next three hundred seconds. It is still held
// briefly, because dropping it entirely puts the synchronous exec back on every 15-second scan — which
// is the #155 above, and it costs the most on exactly the loaded machine that made the probe fail. So:
// seconds rather than minutes, and longer than the registry's own 15-second availability cache so a scan
// does not shell out on every pass.
const TOOLCHAIN_UNANSWERED_TTL_MS = 30 * 1000;
let _toolchain = null;   // { at, ttlMs, answered, nodeVersion, nodeAbsent, bash }

function toolchain() {
  const now = Date.now();
  if (_toolchain && now - _toolchain.at < _toolchain.ttlMs) return _toolchain;
  const node = systemNodeVersion();
  const answered = node !== null;
  _toolchain = {
    at: now,
    ttlMs: answered ? TOOLCHAIN_TTL_MS : TOOLCHAIN_UNANSWERED_TTL_MS,
    answered,
    nodeVersion: node === NODE_ABSENT ? null : node,
    nodeAbsent: node === NODE_ABSENT,
    bash: findBash(),
  };
  return _toolchain;
}

/** Test hook: forget the cached toolchain, so a test can change PATH and probe again. */
function _resetToolchainCache() {
  _toolchain = null;
}

/** Test hook: what the cache is holding, so a test can assert an unanswered probe is not held for minutes. */
function _toolchainCacheState() {
  if (!_toolchain) return null;
  const { answered, ttlMs, nodeAbsent } = _toolchain;
  return { answered, ttlMs, nodeAbsent };
}

/**
 * { ok, reason }. Pi has two undocumented dependencies — Node ≥ 22.19, and a bash on Windows — and a
 * launch without either dies in the terminal with nothing the user can act on. Say it here instead: the
 * spawn path refuses with this reason and Settings shows it (D15).
 */
function probe() {
  const exe = findExecutable();
  if (!exe) {
    return {
      ok: false,
      reason: 'The pi executable was not found. Install Pi (npm i -g @earendil-works/pi-coding-agent), or add it to PATH.',
    };
  }

  // The Node that matters is the one on PATH — that is what the npm shim runs pi under. NOT
  // `process.versions.node`: inside Electron that is the app's own embedded Node (22.x), so a machine
  // whose real node is 18 would sail through the check and then die raw in the terminal, and a machine
  // that IS too old would be told a version number it cannot find anywhere.
  const { nodeVersion, nodeAbsent, bash } = toolchain();
  if (nodeVersion) {
    const [maj, min] = nodeVersion.replace(/^v/, '').split('.').map(Number);
    if (maj < 22 || (maj === 22 && min < 19)) {
      return { ok: false, reason: `Pi needs Node 22.19 or newer; the node on your PATH is ${nodeVersion}.` };
    }
  }
  // No node on PATH at all: pi's npm shim cannot run. (A future non-npm distribution would make this
  // wrong — revisit then; today the shim is how it ships.)
  //
  // Only when we MEASURED that (#546). A question that could not be answered falls open and keeps
  // today's behaviour: the availability probe is a heuristic, and a false negative must never make a
  // working backend unusable — the rule `backends/index.js` states over its own cache.
  if (nodeAbsent) {
    return { ok: false, reason: 'Pi runs on Node, and no node was found on your PATH. Install Node 22.19 or newer.' };
  }

  if (!bash) {
    return {
      ok: false,
      reason: 'Pi needs a bash shell, and none was found. Install Git for Windows (Git Bash) or enable WSL.',
    };
  }
  return { ok: true, exe };
}

/**
 * new:    `pi`
 * resume: `pi --session <id>`      (binary-bound, §5.11 — a Pi session never resumes into another CLI)
 * fork:   `pi --fork <id>`         — the sidebar offers Fork on every session row, and Pi supports it.
 *                                    Dropping `forkFrom` (as the first cut did) does not disable the
 *                                    button: it launches a plain `pi`, i.e. an empty session with no
 *                                    relation to the one the user forked. Silently wrong beats loudly
 *                                    missing, so it is wired.
 * resumeRef: the transcript PATH, when the core has one it wants resumed by file (#862). `--session <id>`
 *           looks in the folder Pi derives from the CURRENT directory and, finding the session in another,
 *           asks "Fork this session?" on stdin (measured, 1.5.2). A path opens the file as it is.
 */
function buildLaunch({ cwd, resume, sessionId, resumeRef, forkFrom, options } = {}) {
  const opts = options || {};
  const fork = forkFrom != null ? forkFrom : opts.forkFrom;
  const args = [];

  if (fork) args.push('--fork', String(fork));
  else if (resume && sessionId) args.push('--session', String(resumeRef || sessionId));
  if (opts.model) args.push('--model', String(opts.model));
  if (opts.provider) args.push('--provider', String(opts.provider));
  if (opts.thinking) args.push('--thinking', String(opts.thinking));
  if (opts.name) args.push('--name', String(opts.name));
  if (opts.models) args.push('--models', String(opts.models));
  if (opts.tools) args.push('--tools', String(opts.tools));
  if (opts.excludeTools) args.push('--exclude-tools', String(opts.excludeTools));
  if (opts.noTools) args.push('--no-tools');
  if (opts.noBuiltinTools) args.push('--no-builtin-tools');
  if (opts.approval === 'approve') args.push('--approve');
  if (opts.approval === 'no-approve') args.push('--no-approve');
  if (opts.offline) args.push('--offline');
  if (opts.appendSystemPrompt) args.push('--append-system-prompt', String(opts.appendSystemPrompt));
  if (opts.useTheme) args.push('--use-theme', String(opts.useTheme));
  if (opts.noContextFiles) args.push('--no-context-files');

  // $VAR refs only — resolved at spawn, dropped when unset. We never read Pi's own credential files.
  // NOTE: a stored `pi /login` OAuth session takes priority over these, so an injected key can be
  // shadowed without any error.
  const env = {
    ANTHROPIC_API_KEY: '$ANTHROPIC_API_KEY',
    OPENAI_API_KEY: '$OPENAI_API_KEY',
  };

  return { command: 'pi', args, env, cwd, spawnMode: 'argv' };
}

// --- The file-store seam (discovery, watching, and the two identity hooks) ---
//
// Pi names its own session (a uuid in its header), so the id we launch under is not the id it records —
// the same problem Codex has, solved in the same place. backends/file-store.js owns the mechanics (#156);
// Pi declares only what is Pi's: the root, what a transcript is called, and how a filename names a session.
const store = createFileStore({
  root: sessionsRoot,
  matches: (name) => name.endsWith('.jsonl'),
  parseSession: parser.parseSession,
  // `<ISO>_<uuid>.jsonl`
  refSuffix: (sessionId) => `_${sessionId}.jsonl`,
  // Pi's filename carries the session's start time — a birth estimate that costs no stat (#209). Unlike
  // Codex' it IS explicit UTC (the trailing Z), but file-store applies the same 24 h reject margin either
  // way and stats every survivor, so the precise birth is unchanged.
  birthHint: (name) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(name);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : null;
  },
});

// `ctx.lastOutputMs` = when this session's PTY last said anything (main.js). Used ONLY to keep a
// silent-but-running turn from being declared idle — never to declare one busy.
function liveState(ref, ctx = {}) {
  return deriveStateFromFileTailGated(ref, Date.now(), ctx);
}

module.exports = {
  id: 'pi',
  // Where this CLI publishes what changed (#528). The core knows none of these pages; it asks each
  // backend, and a backend without a public changelog simply declares nothing.
  changelogSource,
  cliHomeEnv,
  label: 'Pi',
  description: 'Terminal coding agent.',   // shown in the Backends settings list (#212)
  tier: 1,
  axis: 'B',
  status: 'ready',
  monogram: 'Pi',
  colour: 'pi',
  // MEASURED, not read off its keymap — and it holds for one of Pi's two renderers only. Up to 0.99 Pi ran
  // on the NORMAL buffer and ignored ESC[5~/ESC[6~ at its prompt, so xterm held the session history and
  // the bare keys page it here. Since 1.0 its default TUI is fullscreen (`tuiMode`, `--tui-mode`): it draws
  // on the ALTERNATE screen, holds the history itself, and pages it on ESC[5~/ESC[6~ (measured on 1.1.0).
  // `renderer/terminal/page-key-routing.js` asks the live buffer at the press, so on the alternate screen
  // the keys reach Pi; this declaration only answers the regular renderer.
  pageKeyTarget: 'viewport',
  // MEASURED on 1.1.0 (#775): the fullscreen TUI scrolls its history on SGR wheel reports. It asks for them
  // with `?1003h`/`?1006h`, which ConPTY consumes, so xterm sends cursor keys instead; written to the PTY, the
  // reports themselves reach Pi and scroll it. `renderer/terminal/wheel-routing.js` writes them on the
  // alternate screen only, and steps aside where xterm already reports the mouse.
  altScreenWheel: 'sgr',
  // MEASURED in a real pty: Pi's composer inserts a newline on the kitty protocol's CSI 13;2u, so
  // Shift+Enter already worked here before #493 and keeps the sequence it was measured on.
  newlineKeySequence: '\x1b[13;2u',
  supportsFork: true,     // `pi --fork <id>`
  // A session whose working directory is gone (#862): read it, or continue it somewhere else. See ./resume-cwd.js.
  resumeCwd: require('./resume-cwd'),
  supportsSubagents: false,   // fork, yes; subagents, no (#230)
  supportsLiveRebinding: true,
  buildLiveBinding: ({ dir, tag, sessionUrl, log } = {}) => liveBinding.writeBindingExtension({ dir, tag, sessionUrl, log }),
  releaseLiveBinding: (file, log) => liveBinding.removeBindingExtension(file, log),
  // This CLI names its own session, over the binding above, BEFORE it has taken any input — so the
  // report is a readiness signal and the seeding path may wait for it instead of guessing (#640).
  //
  // Measured in the isolated demo rather than read anywhere: seeding on the old rule ("700 ms of quiet")
  // fires about 1.2 s into a startup that keeps printing until 6.2 s, because the pause after the update
  // check already satisfies it — and the CLI then answers the submit with a refusal and leaves the text
  // sitting unsent in its own composer. Held until the binding reported (4.9 s in that run, 2.8 s in
  // another, which is why a number was never going to do it), the same submit was taken with no refusal
  // and an empty composer.
  //
  // It says nothing about any other backend, and it is about the REPORT, not about the re-key the report
  // causes. This CLI is also adopted from its store, and that route is no readiness signal at all: the
  // transcript file is born about 1.8 s in — measured on the same launch, before this report at 2.5 s and
  // before the prompt was taken at 3.2 s. The first draft of this comment asserted that file appears with
  // the first turn, which is exactly what a reader would have to believe for an id comparison to be safe,
  // and the file's own timestamp says otherwise.
  announcesSessionReady: true,
  // The app's handoff and plan conventions, offered inside the session as `/handoff` and `/plan` (#569).
  //
  // Pi takes `--prompt-template <path>` for exactly this, so the app passes a directory it made for
  // this one spawn rather than writing into `~/.pi/agent/prompts/`. A template the USER keeps wins over
  // ours by Pi's own precedence, which is the intended answer to "I want a different /plan".
  //
  // The pair is declared together because `test/backend-parity.test.js` says a hook that allocates and
  // a hook that releases arrive in the same commit — the live-binding pair above is the precedent, and
  // the reason is the same: the release is kept, not the descriptor, because the exit handler runs
  // where this object is out of scope.
  providesPromptTemplates: true,
  buildPromptTemplates: ({ dir, tag, dirs, options, log } = {}) =>
    promptTemplates.writePromptTemplates({ dir, tag, dirs, options, log }),
  releasePromptTemplates: (dir, log) => promptTemplates.removePromptTemplates(dir, log),
  // What the session is given beyond its own setup (`./session-resources.js`): another CLI's skills and
  // commands ("Resources from", #632) and the `subagent` tool (#634), in ONE per-spawn extension (O5). The
  // same pair shape as the two above, for the same reason: the release is kept by the core for the exit
  // handler. It may answer with a promise — the core's resolver reads the source's directories.
  // `supportsSubagents` stays false — that is the seam for a store the app reads, and a subagent child run
  // with `--no-session` writes nothing to read.
  providesSessionResources: true,
  buildSessionResources: (ctx) => sessionResources.buildSessionResources(ctx),
  releaseSessionResources: (file, log) => sessionResources.releaseSessionResources(file, log),
  // Per-spawn MCP injection (spec 34, #808): http servers only — the app's own and a project's external http ones —
  // through a per-spawn extension that registers them with Pi's built-in MCP client (`./mcp-inject.js`). stdio
  // servers stay with the resources extension's MCP section above (#633), so the composer keeps them from here.
  providesMcpInjection: true,
  acceptsMcpTransports: ['http'],
  buildMcpInjection: (ctx) => mcpInject.buildMcpInjection(ctx),
  releaseMcpInjection: (cleanup, log) => mcpInject.releaseMcpInjection(cleanup, log),
  // Per-spawn MCP prune (spec 36): declines for now; no `buildMcpPrune` until a step wires one.
  providesMcpPrune: false,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  mcpReload: () => null,
  // Not a review target (spec 39): a review runs on a pipe, and Pi's pipe driver is pi-native.
  reviewProfile: () => null,
  // Not a task target (spec 41 E4): a task runs on a pipe, and Pi's pipe driver is pi-native.
  taskProfile: () => null,
  // No idle maintenance (spec 45 E2): a terminal has no way in that cannot race the composer; the pipe driver is pi-native.
  idleMaintenance: () => null,
  // The session's flow (spec 46, #826): the session file is the row's `filePath`, so the cheap half touches no disk. The
  // reader is required on first use, never at load. Both halves take their capabilities from `flow-capabilities.js`, so they
  // cannot disagree. One lane: a delegated agent writes no session file (spec 46, T16). pi-native resolves through these.
  sessionFlow: (row) => {
    const hook = require('../flow-hook');
    const answer = require('./flow-capabilities');
    return hook.singleFileFlowAnswer(row, row && row.filePath, { capabilities: answer.CAPABILITIES, limitations: answer.LIMITATIONS });
  },
  readSessionFlow: (sources, opts) => require('./flow-reader').readSessionFlow(sources, opts),
  // External MCP servers (spec 36): stdio through the resources extension's MCP section (`./session-resources.js`),
  // http through the quartet above and Pi's own client (#808); neither takes a per-server `cwd`.
  externalMcpTakes: { transports: ['stdio', 'http'], cwd: false },
  // Lineage (#193): a FORKED Pi session records its origin in the header as `parentSession` — the full
  // path of the parent transcript. A hard link, like Claude's `forkedFrom` and Hermes' parent column.
  //
  // This said "records NO parent reference (verified against a real store)" for several issues, and the
  // survey behind that was not wrong so much as unlucky: only a fork carries the key, and there was no
  // forked session in the store that got looked at. One `pi --fork` transcript settles it, which is why
  // the claim is now backed by the id-bearing filename below rather than by a sentence.
  //
  // The path→id step lives HERE because the convention is Pi's: it names a transcript
  // `<ISO-timestamp>_<uuid>.jsonl`, so the parent's session id is its basename after the underscore. The
  // parser hands over the raw path and stays out of it (§5.9).
  //
  // The WHOLE filename must match that shape, not merely contain an underscore. A looser split answered
  // `backup_copy.jsonl` with the id `copy` — a wrong link, and a `fork` link is rendered as FACT, not as
  // a guess. So a name Pi did not write yields nothing: the sidebar showing no ancestor is right, and
  // showing the wrong one is not recoverable by the reader.
  resolveLineage: (row) => {
    const ref = row && row.lineageParentRef;
    if (!ref) return null;
    const m = PI_TRANSCRIPT_NAME.exec(path.basename(String(ref)));
    return m ? { lineageParentId: m[1], lineageKind: 'fork' } : null;
  },
  // A session's opening slash command (#229): Pi records a local command as its own entry type, which the
  // parser already keeps out of the visible conversation, so no summary here is command markup. Declines.
  openedWithCommand: () => null,
  // The context window of the model the last turn ran on (#620), from Pi's own catalog — see model-windows.js.
  contextWindow: modelWindows.contextWindow,
  // The launch option a resume should carry (#754) — see Claude's `resumeLaunchOptions` for the contract
  // (asked once, on one session's resume only). The last model + provider of the transcript tail, by file order
  // across `model_change` and assistant entries — see ./resume-model.js.
  resumeLaunchOptions: (row, ctx) => resumeModel.resumeLaunchOptions(row, ctx),
  // The recent turns as neutral messages (#507): one bounded tail read of the session file, see ./turn-digest.js.
  readTurnDigest: (row, opts) => (row ? require('./turn-digest').readTurnDigest(row.filePath || null, opts) : null),
  // A file backend's transcript IS the file on the row (#211) — nothing to reconstruct.
  transcriptPathFor: (row) => (row && row.filePath) || null,
  // Does this session still owe a turn (#530)? The answer is pushed by the per-spawn binding extension and
  // remembered in ./turn-queue.js — read that file for why it is not the RPC the issue named, and for what
  // a null answer means. Both halves are declared here so the seam is one backend's business end to end.
  readTurnQueue: (transcriptPath, sinceMs) => turnQueue.readTurnQueue(transcriptPath, sinceMs),
  noteTurnQueue: (sessionId, state) => turnQueue.noteTurnQueue(sessionId, state),
  // Pi keeps no plans store (#227).
  plansDir: () => null,
  // Pi reads AGENTS.md AND CLAUDE.md as its context files (the `noContextFiles` toggle turns both off),
  // so both are its per-project instruction files (#227). the instruction inventory dedupes by path, so declaring
  // CLAUDE.md here does not double it with Claude's own.
  memorySources: (scope) => {
    if (!scope || !scope.projectPath) return [];
    const short = require('../../session/derive-project-path').projectShortName(scope.projectPath);
    return ['AGENTS.md', 'CLAUDE.md'].map(name => ({
      kind: 'file', path: path.join(scope.projectPath, name), displayPath: short + '/', source: 'project',
    }));
  },
  transcriptAccess: 'file',   // one JSONL per session
  normalizeTranscriptEntries: transcriptView.normalizeTranscriptEntries,
  // Shown on the backend's settings page. Pi is the only backend where injecting a key can appear to
  // work and quietly do nothing: a stored `pi /login` OAuth session takes PRIORITY over the env vars we
  // pass, with no error. A user chasing "why is it still on the old account" has no way to see that from
  // inside Switchboard, so say it where they configure it.
  caveat: 'If you have run `pi /login`, its stored OAuth account takes priority over any API key passed in — Pi will use the logged-in account, not the key.',
  // The capability matrix's answers for Pi (#439) — declared, not derived from hook presence; see
  // `src/backends/capabilities.js` for why, and for the catalog these ids come from.
  // Spec 47 (#870): read from the transcript by the parser (`./change-events.js`), every line and not the visible branch (the
  // transcript is a tree). pi-native forwards this through its owner.
  reportsChanges: true,
  // Spec 48 (#877): measured (T1) `totalTokens` = input + output + cacheRead + cacheWrite. The parser writes `costStatus: 'estimated'`
  // when a cost exists (parser.js), never a settled one. pi-native forwards both through its owner.
  cacheAccounting: 'additive',
  costSettled: () => false,
  // Spec 48 V11 (#883): declines. Pi has no usage reading, so there is no window to project.
  reportsUsageWindows: false,
  capabilities: {
    fork: { state: 'limited', note: 'only after its first reply — Pi names its own sessions' },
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
    liveRebinding: 'yes',
    queuedTurn: { state: 'limited', note: 'its extension reports whether a prompt waits, but not how many' },
    contextFill: { state: 'limited', note: "only for a model its own catalog lists with a context window" },
    resumeModel: 'yes',
    turnDigest: 'yes',
    quota: { state: 'no', note: 'reports no plan allowance' },
    mcpInject: { state: 'limited', note: 'http servers only (the app\'s own discovery and review groups, a project\'s external http servers), through a per-session extension and Pi\'s own MCP client, Pi 1.1 or newer; stdio servers travel in the resources extension instead' },
    mcpPrune: { state: 'no', note: 'declines; Pi\'s own MCP servers and the ones Switchboard gives it share one channel, so one cannot be hidden without the other' },
    mcpReload: { state: 'no', note: 'declines; a session of this CLI has no channel to add or drop servers while it runs' },
    review: { state: 'no', note: 'a review runs on a pipe; this CLI\'s pipe driver is pi-native' },
    task: { state: 'no', note: 'a task runs on a pipe, and the pipe driver of this CLI is pi-native' },
    idleMaintenance: { state: 'no', note: 'it needs a pipe, and the pipe driver of this CLI is pi-native' },
    sessionFlow: { state: 'limited', note: 'one lane: a delegated agent writes no session file, so it is one summary step; no permission mode, no approval step in a terminal; risk marks are a built-in pattern list on bash and powershell calls (heuristic), and a pi-native refusal shows as a denied call (spec 46)' },
    usageWindows: { state: 'no', note: 'reports no usage reading' },
    sessionChanges: { state: 'limited', note: 'edits, commits and pushes from its own transcript (every branch); a delegated agent (the subagent tool) runs without a session file, so what it changes is not seen' },
    resourceDiscovery: 'yes',
    resourceDepth: 'yes',
    resourceWrite: { state: 'limited', note: 'its skills and instructions, but not its TypeScript extensions' },
    skillInvoke: 'yes',
    resourcesFrom: 'yes',
    planDirSetting: { state: 'no', note: 'writes no plan documents at all' },
    plans: { state: 'no', note: 'keeps no plans store' },
    projectConfig: 'no',
    viewportPaging: 'yes',
  },
  configFields,
  buildLaunch,
  // The first prompt on the command line (#888), appended by the core after everything else on a fresh launch, so the
  // CLI shows its own start-up screens first and sends the prompt after them.
  // Pi: `pi [options] [--] [@files...] [messages...]`; after `--` the text is a message, never a flag. A text that
  // starts with `@` would be read as a file to attach, so it is declined (the user gets it to insert instead).
  initialPromptArgs: (text) => (/^\s*@/.test(String(text)) ? null : ['--', String(text)]),
  probe,
  findExecutable,
  listModels,
  /**
   * How pi is asked to run one of its skills (#462). Measured in a running session: typing `/git` offers
   * `skill:git-commit`, and completing it puts `/skill:git-commit` in the prompt — the prefix is part of
   * the command, so a bare `/git-commit` is not the same thing.
   */
  skillInvocation: ({ name }) => (name ? '/skill:' + name : null),
  listResources: resources.listResources,
  // #803: Pi's packages and extensions are listing rows already and carry no on/off; the core shows
  // them from `listResources`.
  listPlugins: null,
  listApps: null,
  expandResource: resources.expandResource,   // one level into a listed directory (#440)
  // Pi's skills can be plain markdown files; its extensions are `.ts`/`.js` and are not offered (#441).
  resourceEditing: { extensions: ['.md', '.markdown', '.json'] },
  // Pi reads a skill as a directory or as a bare markdown file; the directory is what is created, because
  // it is the shape that stays right when the skill grows (#441). Its TypeScript extensions are not
  // offered — creating something that RUNS is a different feature.
  resourceScaffolds: [
    { kind: 'skill', layout: 'dir', entryFile: 'SKILL.md', sources: ['skills-directory', 'shared-skills-directory'],
      // #708: the first skill or prompt when its directory is not there yet (`./resources.js`).
      dirFor: (q) => resources.dirFor({ ...q, kind: 'skill' }),
      template: (name) => `---
name: ${name}
description: 
---

` },
    { kind: 'prompt-template', layout: 'file', ext: '.md', sources: ['prompts-directory'],
      dirFor: (q) => resources.dirFor({ ...q, kind: 'prompt-template' }),
      template: (name) => `# ${name}

` },
  ],
  _parseModelList: parseModelList,

  // the dual-mode seam, file side (backends/file-store.js)
  discoverSessions: store.discoverSessions,
  parseSession: parser.parseSession,
  parseSessionIncremental: parser.parseSessionIncremental,
  PARSER_SCHEMA_VERSION: parser.PARSER_SCHEMA_VERSION,
  watchTargets: store.watchTargets,
  deriveState,
  matchLiveSession: store.matchLiveSession,
  liveRefFor: store.liveRefFor,
  liveState,
  // The default, kept rather than measured (#512): nothing here has watched WHEN the transcript header
  // is written. Honest gap — the pre-#512 behaviour, which has not been observed to misfire for pi.
  recordAppearsAt: 'spawn',

  // Pi writes its cwd ONCE, on the header line — so a remap has to touch that one line, and Pi's
  // transcripts move with the project like everyone else's (#171).
  rewriteProjectPath: (filePath, oldPath, newPath) =>
    rewriteTranscript(filePath, oldPath, newPath, piLine),

  // ...and they are deleted with it. "Delete this project's sessions" used to clear Claude's store only,
  // so Pi's transcripts survived and came back the day the project was unhidden.
  deleteSessions: (filePaths) => deleteTranscripts(filePaths, sessionsRoot()),
  // Pi's project trust lives in its own `trust.json` (#406), separate from the sessions store.
  projectTrust: { get: trust.get, getMany: trust.getMany, set: trust.set },

  // #632: Pi TAKES OVER another backend's resources ("Resources from"); it offers none of its own to
  // anybody, so it declares no `sharedResources`. What it can take: skills (`--skill`, which Pi reads in
  // the same SKILL.md shape the others write) and commands (expanded by its per-spawn extension, because
  // `--prompt-template` leaves `` !`…` `` and `@file` as text — measured, spec 31).
  sharedResources: null,
  // Agents (#639) run through the `subagent` tool, so they are taken only while that tool is on — the
  // per-launch half is `declinesSharedResource`, which the core asks beside the trust question.
  // MCP servers (#633) are started by a section of the same per-spawn extension, and only while their own
  // toggle is on — the same per-launch hook answers for them.
  // Hooks (#635) are a further section of it, on the same terms: the source's commands run on Pi's own
  // lifecycle events, only while their toggle is on, and a project's only when Pi trusts the project.
  acceptsSharedResources: ['skill', 'command', 'agent', 'mcp-server', 'hook'],
  declinesSharedResource: (ctx) => sessionResources.declinesSharedResource(ctx),
  // Whether this launch may be handed a source's PROJECT-scope directories (owner decision E1). A path on
  // Pi's command line is loaded whether or not the project is trusted, so passing one would read the
  // project's instructions before anybody trusted it; the question is therefore answered the way Pi would
  // answer it for its own project resources: this run's override first, then the saved decision. No saved
  // decision is NOT trust — Pi would ask, and an unasked yes is the thing E1 refuses.
  trustsProjectResources: ({ projectPath, options } = {}) => {
    const approval = options && options.approval;
    if (approval === 'approve') return true;
    if (approval === 'no-approve') return false;
    if (!projectPath) return false;
    try { return trust.get(projectPath) === true; } catch { return false; }
  },

  sessionsRoot,
  setRoot,
  _resetToolchainCache,
  _toolchainCacheState,
  _provesNodeIsAbsent: provesNodeIsAbsent,
};
