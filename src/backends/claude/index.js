// backends/claude/index.js — the Claude Code backend descriptor (the default; status 'ready').
//
// A THIN ADAPTER (00 §4, 02-file-map): Claude's heavy parse/state/discovery logic lives in the format
// modules alongside this descriptor — session-reader.js (was read-session-file.js) and folder-reader.js.
// Since #188 the CORE reads Claude's sessions THROUGH this descriptor (session-cache.js pulls the raw
// readers off the module.exports below, the way it goes through Codex's or Pi's), so the readers moved
// in here and this descriptor re-exports them:
//   - buildLaunch  reproduces the inline claude-arg logic (main.js:3052-3086) byte-identically.
//   - discoverSessions  = FILE mode over ~/.claude/projects (reuses enumerateSessionFiles).
//   - parseSession({kind:'file'})  delegates to session-reader.js; parseSessionIncremental wraps its
//     incremental reader for the watcher hot path.
//   - deriveState  is null — Claude's busy/idle comes from the existing session-transitions folder
//     watch (detectSessionTransitions), not a per-event function.
//   - watchTargets  = the projects dir root(s).
'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');
const { readSessionFile, readSessionFileIncremental, enumerateSessionFiles, resolveJsonlPath, subagentSessionId, readSubagentMeta, PARSER_SCHEMA_VERSION: readerVersion, openedWithCommand: readerOpenedWithCommand, readModelFromTail } = require('./session-reader');
const appToolTexts = require('../app-tool-texts');
const transcriptView = require('./transcript-view');
// The per-spawn hook settings that tie a /clear to its terminal (#223).
const liveBinding = require('./live-binding');
const resources = require('./resources');
const mcpServers = require('./mcp-servers');
const mcpInject = require('./mcp-inject');
const mcpPrune = require('./mcp-prune');
const hooksConfig = require('./hooks-config');

// This CLI's tool names onto the neutral words (`../tool-vocabulary.js`). Named here because TWO
// declarations read it — an agent's `tools` line (#639) and a hook's matcher (#635) — and they name the
// same things: a second copy is a table that agrees today and drifts on the next tool.
const AGENT_TOOL_WORDS = Object.freeze({
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  Grep: 'search-text',
  Glob: 'find-files',
  LS: 'list-dir',
  Bash: 'shell',
});
const plugins = require('./plugins');
const globalInstructions = require('./global-instructions');
// Who is holding a session right now (#172) — the CLI is the only one that knows.
const liveAgents = require('./live-agents');
const { findOnPath, readFileTailAsync, MAX_TAIL_BYTES } = require('../file-store');
const { readFolderSessions } = require('./folder-reader');
const { encodeProjectPath } = require('../../session/encode-project-path');
const { projectShortName } = require('../../session/derive-project-path');
const { changelogSource } = require('./changelog');
const modelWindows = require('./model-windows');

// Claude's home directory (~/.claude, or the isolated demo/sandbox home) is the PARENT of its projects
// store root — always. Deriving it from _roots[0] keeps plans + global memory isolated by the same
// SWITCHBOARD_STORE_CLAUDE override that isolates the session scan, with no second env var (#227).
function claudeHome() {
  return path.dirname(_roots[0]);
}

// Claude's session store root. main.js overrides it with its own PROJECTS_DIR at init (and tests point it
// at a fixture) via setRoots() — but the DEFAULT follows SWITCHBOARD_STORE_CLAUDE too, and leaving that
// out is a trap rather than a nicety: anything that reads a Claude path BEFORE main.js has called
// setRoots gets the user's real home, and reports it as if it were the isolated one. Measured while
// auditing the resource readers, which resolve `claudeHome()` from this very value.
let _roots = [process.env.SWITCHBOARD_STORE_CLAUDE || path.join(os.homedir(), '.claude', 'projects')];

function setRoots(roots) {
  if (Array.isArray(roots) && roots.length) _roots = roots.slice();
}

// Where the CLI ITSELF writes (#241). SWITCHBOARD_STORE_CLAUDE isolates where Switchboard LOOKS; it does
// not move the CLI's own store, so a session launched from an isolated (demo/sandbox) instance still
// landed in the user's real ~/.claude and the isolated app never saw it. Claude resolves everything it
// owns from CLAUDE_CONFIG_DIR — including `<dir>/projects` — so pointing it at claudeHome() puts the
// transcript exactly where we are scanning.
//
// Returns null unless the scan is actually isolated: a normal launch must NOT carry a CLAUDE_CONFIG_DIR
// nobody asked for, or the app would start dictating the CLI's home to every user.
// Derived from the env var itself, not from _roots: the two agree in the app (main.js seeds the roots
// from exactly this variable), but reading it here means the answer cannot depend on whether setRoots()
// has run yet — a hook that silently hands back the REAL home would look like isolation and not be one.
function cliHomeEnv() {
  const store = process.env.SWITCHBOARD_STORE_CLAUDE;
  if (!store) return null;
  return { CLAUDE_CONFIG_DIR: path.dirname(store) };
}

// Claude can fork a session (`--resume <id> --fork-session`). The sidebar's Fork button is gated on
// this: a backend that cannot fork must not OFFER it, because "cannot fork" degrades silently into
// "launch an unrelated empty session" — which is what Codex and Hermes did until the final review.
const supportsFork = true;
// Claude spawns Task-tool subagents that write <parent>/subagents/agent-<id>.jsonl (#230). It is the only
// backend with the concept today; declared so the core/renderer/settings ask rather than assume Claude.
const supportsSubagents = true;

// Claude's launch options — the schema the Settings "Launch defaults" panel and the generated Configure
// dialog are both built from (§4a). These option ids are the ones the spawn path already speaks, so a
// stored default and a one-off override share one vocabulary.
//
// `dangerously-skip` is a CHOICE of permissionMode rather than a separate boolean: the two are mutually
// exclusive in the CLI (the skip flag wins), and two controls for one decision is how you end up with a
// UI that can express "plan AND skip".
const configFields = [
  // The full set the CLI accepts (as offered by the old Sessions & CLI form), plus the skip flag as a
  // mutually-exclusive choice. 'default' = send no --permission-mode at all.
  // `bypassPermissions` and `restricted` below cannot both be on — the CLI refuses the combination and the
  // session dies at spawn (#537). Named at both ends, because whichever one a user turns on second is the
  // one they will look at.
  { id: 'permissionMode', label: 'Permission mode', type: 'select',
    choices: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions', 'dangerously-skip'],
    choiceLabels: {
      // No flag is sent, so this is whatever Claude starts in by itself (#776): its settings' `defaultMode`,
      // else auto mode since Claude Code 2.1.284 where the model allows it, else asking each time.
      'default': "Default — Claude's own setting",
      'acceptEdits': 'Accept Edits — auto file edits',
      'plan': 'Plan — read-only',
      'auto': 'Auto — auto-approve (preview)',
      'dontAsk': "Don't Ask — auto-deny unless allowed",
      'bypassPermissions': 'Bypass — skip all prompts',
      'dangerously-skip': 'Dangerous Skip — skip every safety prompt',
    },
    default: 'default',
    description: 'Which tool calls Claude asks about before running them.',
    more: 'Default sends nothing: the mode in your Claude settings applies, and without one Claude starts in auto mode (since Claude Code 2.1.284, where the model supports it; older versions ask each time).' },
  { id: 'model', label: 'Model', type: 'text', default: '', modelDiscovery: true,
    description: 'An alias (opus, fable, sonnet, haiku) or a model id; empty uses Claude\'s own default.' },
  // #878. `--effort` applies to an interactive session too (its help carries no "only works with --print").
  // `choicesPerModel`: the form narrows the levels to the ones the chosen model lists (`listModels` answers them
  // per model, ./models.js); a model typed by hand gets the whole list. Measured: a level the model does not take
  // is not refused — the session starts and runs — so the narrowing is about offering the truth, not a guard.
  { id: 'effort', label: 'Effort', type: 'select',
    choices: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
    choiceLabels: { '': "Claude's default", low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' },
    default: '', choicesPerModel: 'model',
    description: 'How hard the model thinks before it answers.',
    more: 'Only the levels the chosen model takes are offered. Empty uses Claude\'s own setting.' },
  { id: 'worktree', label: 'Git worktree', type: 'toggle', default: false },
  // `requires`: this option only means anything while another one is on. Declared, so the generated UI
  // and the contract test both know it — an option that silently does nothing on its own is exactly the
  // kind of dead control #160 exists to prevent.
  { id: 'worktreeName', label: 'Worktree branch name', type: 'text', default: '', requires: 'worktree' },
  { id: 'chrome', label: 'Chrome', type: 'toggle', default: false },
  { id: 'addDirs', label: 'Additional directories', type: 'text', default: '' },
  // #537. Both of these change what an INTERACTIVE session does, which is the test every flag in this list
  // has to pass — the ones that only mean something under `--print` are audited and excluded instead.
  //
  // `restricted` is the opposite direction from `--dangerously-skip-permissions`, which this backend
  // deliberately does not offer: it REMOVES the tools that run commands, so offering it is consistent with
  // that stance rather than against it.
  //
  // The description is long because the flag is: read from the CLI's own help rather than from its name,
  // it also drops WebFetch, IGNORES the user/project/local settings files, and confines the file tools to
  // the working directories. Two of those matter here and would surprise anyone who read only the label:
  // it refuses `permissionMode: bypassPermissions` and the session dies at spawn with
  // "bypassPermissions not supported in restricted mode" (measured), and ignoring `~/.claude/settings.json`
  // takes Switchboard's own attention hook with it, so busy/ready falls back to the terminal heuristic.
  // The per-spawn `--settings` binding still applies — restricted honours that one.
  { id: 'restricted', label: 'Restricted mode', type: 'toggle', default: false,
    description: 'Removes the tools that run commands or code, and WebFetch.',
    more: "Also ignores your settings files, which turns off Switchboard's attention hook, and refuses the Bypass permission mode: that combination fails to start." },
  { id: 'autocompact', label: 'Auto-compact window', type: 'text', default: '',
    description: 'When the CLI compacts by itself: auto, or a size from 100k to 1M; empty lets the CLI decide.',
    more: 'Examples: 500k, 200000, or 200 as shorthand. An unparseable value stops the session from starting.' },
  // `appliesAt: 'spawn'`: NOT part of the argv this function builds. main.js applies these at the spawn
  // site — mcpEmulation starts the MCP bridge and appends `--ide`, and afkTimeoutSec becomes an env var.
  // They are still this backend's options and still cascade like any other; they just do not land in
  // `args`. Say so, rather than let a test discover it.
  //
  // `preLaunchCmd` used to be here too. It never belonged to Claude: it is a raw shell prefix and has
  // nothing to do with which CLI follows it. The registry adds it to EVERY backend now
  // (backends/index.js, UNIVERSAL_FIELDS).
  { id: 'mcpEmulation', label: 'IDE emulation (MCP bridge)', type: 'toggle', default: true, appliesAt: 'spawn' },
  // Spec 37: the read-only `discovery` group of spec 35, offered over the per-session `--mcp-config` row rather
  // than the `--ide` bridge (claude-native has no bridge, and takes this field by reference). No `diffTool`
  // here: diffs stay on `--ide`. The wording names no bridge for that reason.
  { id: 'discoveryTools', label: 'Offer the session discovery tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.discoveryTools({ via: 'a per-session MCP server named switchboard', vendorNote: 'another vendor\'s conversation reaches Anthropic\'s model', approval: 'its own permission rules still apply (in auto mode a read-only call may run without a prompt)' }) },
  // Spec 39: the `review` group, over the same per-session `--mcp-config` row (claude-native takes it by reference).
  { id: 'reviewTools', label: 'Offer the review tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.reviewTools({ approval: 'its own permission rules still apply' }) },
  { id: 'taskTools', label: 'Offer the task tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.taskTools({ approval: 'its own permission rules still apply' }) },
  { id: 'browserTools', label: 'Offer the browser tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.browserTools({ approval: 'its own permission rules still apply' }) },
  { id: 'sshTools', label: 'Offer the SSH tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.sshTools({ approval: 'its own permission rules still apply' }) },
  { id: 'contextTools', label: 'Offer the context tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.contextTools({ approval: 'its own permission rules still apply' }) },
  { id: 'docsTools', label: 'Offer the documentation tools', type: 'toggle', default: false, appliesAt: 'spawn',
    ...appToolTexts.docsTools({ approval: 'its own permission rules still apply' }) },
  // Named for what it does NOW (#559). The CLI stopped auto-continuing a question by default and grew a
  // setting of its own for it, so this field no longer switches that behaviour off — it switches it on,
  // for one session, which is the thing the CLI can only do globally. `0` and empty are NOT the same
  // answer: both send no variable, but `0` wins its scope and empty falls through to the wider one.
  { id: 'afkTimeoutSec', label: 'Question auto-continue after (s)', type: 'number', default: '', appliesAt: 'spawn',
    description: 'Let this session answer its own AskUserQuestion dialog after N seconds, with whatever is selected so far.',
    more: '0 means not here, whatever a wider scope says. Empty inherits that wider scope; if nothing is set anywhere the CLI decides (it does not auto-continue unless its own "Question auto-continue timeout" setting says so).' },
];

// Build the Claude argv exactly as main.js:3052-3086 does today. Returns a clean argv array (the
// spawn path shell-quotes it via quoteArgvForShell); the `claude` binary + spawnMode:'shell' match
// today's path. MCP `--ide`, preLaunchCmd prefixing and env injection stay at the spawn site
// (they depend on the started MCP server + live settings) — this only owns the base arg logic.
function buildLaunch({ cwd, resume, sessionId, forkFrom, options } = {}) {
  const opts = options || {};
  const fork = forkFrom != null ? forkFrom : opts.forkFrom;
  const args = [];

  if (fork) {
    args.push('--resume', String(fork), '--fork-session');
  } else if (!resume) {
    args.push('--session-id', String(sessionId));
  } else {
    args.push('--resume', String(sessionId));
  }

  // The descriptor owns the translation (§4a). `permissionMode: 'dangerously-skip'` is the schema's way
  // of saying it; `dangerouslySkipPermissions: true` is the legacy shape the Configure dialog and older
  // stored sessions still send. Both mean the same flag, and neither combines with --permission-mode.
  const skip = opts.dangerouslySkipPermissions || opts.permissionMode === 'dangerously-skip';
  if (skip) {
    args.push('--dangerously-skip-permissions');
  } else if (opts.permissionMode && opts.permissionMode !== 'default') {
    args.push('--permission-mode', String(opts.permissionMode));
  }
  // `model` is declared in configFields (and settable as a per-backend launch default), so it must
  // actually reach the CLI — otherwise the user sets a model and nothing happens. Nothing sent one
  // before this, so an unset model keeps the argv byte-identical to the pre-refactor command.
  if (opts.model) {
    args.push('--model', String(opts.model));
  }
  if (opts.effort) args.push('--effort', String(opts.effort));
  if (opts.worktree) {
    args.push('--worktree');
    if (opts.worktreeName) args.push(String(opts.worktreeName));
  }
  if (opts.chrome) {
    args.push('--chrome');
  }
  if (opts.addDirs) {
    const dirs = String(opts.addDirs).split(',').map(d => d.trim()).filter(Boolean);
    for (const dir of dirs) args.push('--add-dir', dir);
  }
  // `appendSystemPrompt` used to be read here and is not any more (#562). It was never a control anyone
  // could reach: its one caller was the schedule creator, which put the generated system prompt on the
  // resume, and #246 removed the scheduled-tasks feature without taking the branch with it. No
  // `configFields` entry declared it, so no settings page offered it, no scope stored it and the Configure
  // dialog could not set it — an argv path that stated a capability the app did not have. Why it was not
  // declared instead of removed is recorded with the exclusion, in `scripts/check-claude-help.js`.
  if (opts.restricted) {
    args.push('--restricted');
  }
  if (opts.autocompact) {
    args.push('--autocompact', String(opts.autocompact));
  }

  return { command: 'claude', args, env: {}, cwd, spawnMode: 'shell' };
}

// FILE-mode discovery over the Claude projects root(s). Yields the same session set as today's scan
// (top-level session .jsonl + subagent transcripts), as {kind:'file'} handles. The scanner (T-4.2)
// consumes these; project bucketing stays central (derive-project-path), so no projectPath here.
function discoverSessions() {
  const out = [];
  for (const root of _roots) {
    let folders;
    try {
      // Skip `.git` like every other scan site (workers/scan-projects.js, session-cache.js) so a
      // stray git dir under the projects root is never mistaken for a project folder.
      folders = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== '.git');
    } catch { continue; }
    for (const dirent of folders) {
      const folder = dirent.name;
      const folderPath = path.join(root, folder);
      for (const f of enumerateSessionFiles(folderPath)) {
        out.push({
          kind: 'file',
          path: f.filePath,
          sessionId: f.sessionId,
          parentSessionId: f.parentSessionId,
          folder,
          root,
        });
      }
    }
  }
  return out;
}

// Parse one file handle -> the normalised session row, delegating to read-session-file.js. The
// scanner supplies the decoded projectPath (central derive-project-path); pass it through opts.
function parseSession(handle, opts = {}) {
  if (!handle || handle.kind !== 'file') return null;
  const { projectPath, folder } = opts;
  return readSessionFile(handle.path, folder != null ? folder : handle.folder, projectPath, opts);
}

// Incremental variant of parseSession — the SAME contract codex/pi expose (backends/*/parser.js):
// returns `{ row, parseState }`, where `parseState` is the opaque, serializable resume state to hand
// back as `prev` on the next call (null → full first read). Claude's own reader speaks `{session, next}`
// (or `null`); this wrapper normalises that shape so a generic consumer sees one contract across every
// backend. The Claude hot path calls `readSessionFileIncremental` raw (session-cache.js), so its
// `{session,next}` shape is unchanged — only this descriptor-level wrapper maps it.
function parseSessionIncremental(handle, opts = {}, prev = null) {
  if (!handle || handle.kind !== 'file') return { row: null, parseState: null };
  const { projectPath, folder } = opts;
  const parentSessionId = opts.parentSessionId != null ? opts.parentSessionId : handle.parentSessionId;
  const res = readSessionFileIncremental(handle.path, folder != null ? folder : handle.folder, projectPath, { parentSessionId, forceChanges: opts.forceChanges, turnsAsDelta: opts.turnsAsDelta }, prev);
  if (!res) return { row: null, parseState: null };
  return { row: res.session, parseState: res.next };
}

// STORE-level watch targets: Claude's projects root dir(s). The live watcher (T-4.8) watches these.
function watchTargets() {
  return _roots.map(p => ({ kind: 'dir', path: p }));
}

// Per-project TRUST, and how to move a transcript to a new project path (#171). Both are the backend's
// own business — Claude keeps trust in ~/.claude.json and writes `cwd` on every line; Codex keeps trust
// in its config.toml and writes cwd once, in its header. A backend that has neither declares neither,
// and the project manager stops pretending it speaks for everyone.
const claudeConfig = require('./config');
const { rewriteTranscript, claudeLine } = require('../rewrite-cwd');

const projectTrust = {
  get: (projectPath) => {
    try {
      const answer = claudeConfig.getProjectTrust([projectPath]).get(projectPath);
      return answer === undefined ? null : answer;
    } catch { return null; }
  },
  // Many projects at once — the Projects admin asks for every row it renders, and `get` reads and parses
  // the config file each time it is called. Which key the CLI reads stays in here: only this backend knows
  // how its own config spells a path, and for trust that is the CLI's exact key, not a folded one (#627).
  getMany: (projectPaths) => {
    try { return claudeConfig.getProjectTrust(projectPaths); } catch { return new Map(); }
  },
  // Where each answer comes from, for a manager that has to say more than yes or no (#627): `{ scope, gate }`
  // per path — 'own', 'shared' (a repository root other checkouts share) or 'inherited' (a trusted ancestor),
  // and the path that decides. Neutral words, so the renderer can phrase them without knowing whose they are.
  describeMany: (projectPaths) => {
    const out = new Map();
    try {
      for (const [p, d] of claudeConfig.describeProjectTrust(projectPaths)) {
        out.set(p, { trusted: d.trusted, scope: d.scope, gate: d.gate, trustedAbove: !!d.trustedAbove });
      }
    } catch { /* no description: the manager shows the plain answer */ }
    return out;
  },
  set: (projectPath, trusted) => claudeConfig.setProjectTrust(projectPath, trusted),
  // A remap's trust move, which get-then-set cannot do right for Claude (#627): trust is keyed by a repository's
  // ROOT, so two paths in one repository share a gate, and a gate may be shared with every other checkout of a
  // repository. Moving within one gate is nothing to do. Un-trusting a gate the old path only sits inside
  // would take trust away from everything else keyed there, and granting a gate the new path only sits inside
  // would trust a whole other repository without the confirmation every other grant asks for — so each side is
  // written only where the path owns its gate. Where it does not, the new place asks for trust again.
  move: (oldPath, newPath) => {
    const oldKey = claudeConfig.cliProjectKey(oldPath);
    const newKey = claudeConfig.cliProjectKey(newPath);
    if (oldKey === newKey) return { ok: true, moved: false };
    // Only trust the old path held in its OWN key travels: inherited or shared trust stays where it was given.
    const was = claudeConfig.describeProjectTrust([oldPath], undefined, undefined, { fresh: true }).get(oldPath);
    if (!was || was.trusted !== true || was.scope !== 'own') return { ok: true, moved: false };
    if (newKey !== claudeConfig.cliDirKey(newPath)) return { ok: true, moved: false };
    const granted = claudeConfig.setProjectTrust(newPath, true);
    if (granted && granted.error) return granted;
    if (oldKey === claudeConfig.cliDirKey(oldPath)) {
      const revoked = claudeConfig.setProjectTrust(oldPath, false);
      if (revoked && revoked.error) return revoked;
    }
    return { ok: true, moved: true };
  },
};

// Per-project META and CONFIG ownership (#211). Claude keeps a projects table in ~/.claude.json —
// trust, MCP servers, allowed tools, last cost, tokens — and the Projects admin used to read it
// directly, as if it were the app's own store. It is Claude's, so Claude declares it; a backend with no
// such store declares no `projectMeta`, and the admin shows no columns for it rather than Claude's.
const projectMeta = {
  // Display-ready columns per project: Map<projectPath, Array<{ id, label, value, title? }>>. The
  // renderer draws label/value pairs and names no backend. An unknown project gets [].
  getMany: (projectPaths) => {
    const out = new Map();
    let meta;
    try { meta = claudeConfig.getProjectClaudeMeta(); } catch { meta = new Map(); }
    for (const p of projectPaths) {
      const m = meta.get(claudeConfig.normalizeClaudePath(p));
      if (!m) { out.set(p, []); continue; }
      // `value` is display-ready and self-contained (carries its own unit) so a neutral renderer can join
      // them into one info cell without knowing what any column means.
      const cols = [];
      if (m.mcpServersCount) cols.push({ id: 'mcp', label: 'MCP servers', value: m.mcpServersCount + ' MCP', title: 'MCP servers configured' });
      if (m.allowedToolsCount) cols.push({ id: 'tools', label: 'Allowed tools', value: m.allowedToolsCount + ' tools', title: 'Allowed tools' });
      if (typeof m.lastCost === 'number') cols.push({ id: 'cost', label: 'Last cost', value: '$' + m.lastCost.toFixed(2), title: 'Last session cost' });
      out.set(p, cols);
    }
    return out;
  },
  // Every project path Claude's config knows — the config-only fold-in and the prune gate ask this.
  knownProjects: () => {
    try {
      const cfg = claudeConfig.readClaudeConfig();
      if (!cfg || !cfg.projects || typeof cfg.projects !== 'object') return [];
      return Object.keys(cfg.projects).map((k) => claudeConfig.normalizeClaudePath(k));
    } catch { return []; }
  },
  has: (projectPath) => {
    try {
      const cfg = claudeConfig.readClaudeConfig();
      if (!cfg || !cfg.projects || typeof cfg.projects !== 'object') return false;
      const norm = claudeConfig.normalizeClaudePath(projectPath);
      return Object.keys(cfg.projects).some((k) => claudeConfig.normalizeClaudePath(k) === norm);
    } catch { return false; }
  },
  // Move / drop this project's WHOLE ~/.claude.json entry (trust + meta together).
  rename: (oldPath, newPath) => claudeConfig.renameProjectEntry(oldPath, newPath),
  remove: (projectPath) => claudeConfig.removeProjectEntry(projectPath),
  removeLabel: 'Delete entry in ~/.claude.json (trust, MCP, cost)',
};

/**
 * Rewrite this session's transcript so it belongs to `newPath`.
 *
 * Answers `{ ok, changed }` / `{ ok: false, reason }` since #557 — a bare `false` could not tell "there
 * was nothing of ours in this file" from "the CLI has it open and we could not write it", so the remap
 * counted both as success.
 */
function rewriteProjectPath(filePath, oldPath, newPath) {
  return rewriteTranscript(filePath, oldPath, newPath, claudeLine);
}

/**
 * Hand over this project's transcripts — THE FILES ON THE ROWS, not the folder they happen to sit in.
 *
 * This used to remove every store folder that resolved to the project, and that was safe only while a
 * folder and a project were the same thing. Since #157 they are not: a session is attributed to the tree
 * it works in, so a folder created from one cwd can hold sessions that now belong to somewhere else. A
 * recursive folder delete took those with it — sessions of a DIFFERENT project, that the Remove dialog
 * had never counted and never offered. It also removed the transcripts of Axis-A templates, whose rows
 * are not Claude's and therefore survived, leaving rows pointing at files that no longer existed.
 *
 * So: delete exactly the transcripts the caller names (they come from this project's cached rows), plus
 * what belongs to each of them — the `.meta.json` sidecar and, for a parent session, its `subagents/`
 * directory. A folder left with nothing in it is then removed as the empty shell it is.
 */
function deleteSessions(filePaths, { projectsDir } = {}) {
  if (!projectsDir || !Array.isArray(filePaths) || !filePaths.length) return { removed: 0, failed: [] };
  const root = path.resolve(projectsDir) + path.sep;

  let removed = 0;
  const failed = [];
  const touched = new Set();

  for (const file of filePaths) {
    if (!file) continue;
    const resolved = path.resolve(file);
    if (!resolved.startsWith(root)) continue;   // never step outside the store
    // A subagent's file is listed on its own row, so it may already be gone with its parent. Only a file
    // that was really there counts as removed — the dialog reports this number.
    const existed = fs.existsSync(resolved);
    try {
      fs.rmSync(resolved, { force: true });
      fs.rmSync(resolved.replace(/\.jsonl$/, '.meta.json'), { force: true });
      fs.rmSync(resolved.replace(/\.jsonl$/, ''), { recursive: true, force: true });  // subagents/, if any
      if (existed) removed++;
      touched.add(path.dirname(resolved));
    } catch {
      failed.push(file);
    }
  }

  for (let dir of touched) {
    // Up from the transcript, dropping every directory that is now empty. `root` carries a trailing
    // separator, so the store folder itself never satisfies this and is never removed.
    while (path.resolve(dir).startsWith(root)) {
      let entries;
      try { entries = fs.readdirSync(dir); } catch { break; }
      if (entries.length) break;
      try { fs.rmdirSync(dir); } catch { break; }
      dir = path.dirname(dir);
    }
  }

  return { removed, failed };
}

// ── The context window a session's last turn ran against (#620) ──────────────────────────────────────
//
// The transcript names the model, never the window, and `[1m]` decides it for some models. So the answer
// combines the stored last turn (`lastModel`, `lastModelSpec`) with every other spec that can say `[1m]`:
// the stored launch `model` option (passed as `--model`), `ANTHROPIC_MODEL` in the session's environment,
// then the CLI's settings cascade — project-local, project, user — which is also where the CLI saves a
// `/model` choice. The table and the precedence live in `model-windows.js`.
//
// Asked once per row whenever the sidebar payload is built, so what the settings cascade says is cached for a
// few seconds rather than read per row — keyed per PROJECT plus the user file, because a sidebar holds many
// rows per project and even three path joins per row add up. A changed file is picked up within one TTL of
// the read that last saw it.
const SETTINGS_TTL_MS = 5000;
const _settingsModelCache = new Map();   // file -> { at, model }
const _projectSpecsCache = new Map();    // projectPath|home -> { at, specs }

/** The `model` a settings file's text names, or null. A BOM is legal in a file this app itself wrote back (safe-write keeps the one it found). */
function modelOfSettingsText(text) {
  try {
    const parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed.model === 'string' && parsed.model.trim()) return parsed.model.trim();
  } catch { /* absent or unreadable settings say nothing about the model */ }
  return null;
}

/** `{ model, at }` for one settings file — `at` is when that answer was READ, which a memo must not outlive. */
function settingsModel(file, now) {
  const hit = _settingsModelCache.get(file);
  if (hit && now - hit.at < SETTINGS_TTL_MS) return hit;
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* absent */ }
  const entry = { model: text == null ? null : modelOfSettingsText(text), at: now };
  _settingsModelCache.set(file, entry);
  return entry;
}

/** The files of the settings cascade for a project, highest precedence first: local, project, user. */
function settingsFiles(projectPath) {
  const files = projectPath
    ? [path.join(projectPath, '.claude', 'settings.local.json'), path.join(projectPath, '.claude', 'settings.json')]
    : [];
  files.push(path.join(claudeHome(), 'settings.json'));
  return files;
}

function settingsKey(projectPath) {
  return (projectPath || '') + '\u0000' + claudeHome();
}

/**
 * The settings cascade's model specs for a project, highest precedence first: local, project, user.
 * The memo is dated by its OLDEST file answer, not by when it was assembled, so no project keeps a
 * user-file value longer than one TTL after it was read, and two projects cannot disagree about it for long.
 */
function settingsSpecs(projectPath) {
  const now = Date.now();
  const key = settingsKey(projectPath);
  const hit = _projectSpecsCache.get(key);
  if (hit && now - hit.at < SETTINGS_TTL_MS) return hit.specs;
  const answers = settingsFiles(projectPath).map((file) => settingsModel(file, now));
  const specs = answers.map((a) => a.model).filter(Boolean);
  _projectSpecsCache.set(key, { at: Math.min(...answers.map((a) => a.at)), specs });
  return specs;
}

/**
 * `settingsSpecs` for a caller that must not block the main thread (the resume hook, #754): the same memos,
 * the same answer, read through `fs.promises`. Both variants fill one cache, so a sidebar payload that just
 * read the files spares the hook its reads and the other way round.
 */
async function settingsSpecsAsync(projectPath) {
  const now = Date.now();
  const key = settingsKey(projectPath);
  const hit = _projectSpecsCache.get(key);
  if (hit && now - hit.at < SETTINGS_TTL_MS) return hit.specs;
  const answers = await Promise.all(settingsFiles(projectPath).map(async (file) => {
    const memo = _settingsModelCache.get(file);
    if (memo && now - memo.at < SETTINGS_TTL_MS) return memo;
    let text = null;
    try { text = await fs.promises.readFile(file, 'utf8'); } catch { /* absent */ }
    const entry = { model: text == null ? null : modelOfSettingsText(text), at: now };
    _settingsModelCache.set(file, entry);
    return entry;
  }));
  const specs = answers.map((a) => a.model).filter(Boolean);
  _projectSpecsCache.set(key, { at: Math.min(...answers.map((a) => a.at)), specs });
  return specs;
}

/**
 * Every spec that can say `[1m]` for a launch, highest precedence first, the CLI's own order: the `--model` a
 * launch passes (`opts.launchOptions.model`, the stored default for this backend/template in this project —
 * #620, O5), then ANTHROPIC_MODEL, then the settings files (`configured`). `opts.env` is the layer the launch
 * adds over this process's environment — read for the one variable, NOT spread: `process.env` enumerates
 * slowly, and `contextWindow` runs once per row of every sidebar payload (299 ms against 10 ms for 2 000 rows
 * when it was spread). A value that still holds a `$VAR` reference names no model.
 */
function collectSpecs(opts, configured) {
  const callerEnv = (opts && opts.env) || {};
  const envModel = Object.prototype.hasOwnProperty.call(callerEnv, 'ANTHROPIC_MODEL')
    ? callerEnv.ANTHROPIC_MODEL : process.env.ANTHROPIC_MODEL;
  const usable = (v) => typeof v === 'string' && v.trim() && !v.includes('$');
  const launchModel = opts && opts.launchOptions && opts.launchOptions.model;
  return [
    ...(usable(launchModel) ? [launchModel.trim()] : []),
    ...(usable(envModel) ? [envModel.trim()] : []),
    ...configured,
  ];
}

/**
 * `{ windowTokens, source }` for a stored row, or null when its model has no known window.
 * `opts.env` is what the launch layers over this process's environment — the user's per-backend variables,
 * a template's own bundle — and it is LAYERED here too, never a replacement, so a caller that passes only
 * its additions does not lose an `ANTHROPIC_MODEL` the process carries.
 */
function contextWindow(row, opts = {}) {
  // A row naming no model has no window, and asking the settings files for it would only cost reads.
  if (!row || (!row.lastModel && !row.lastModelSpec)) return null;
  const v = modelWindows.applyReport(row, modelWindows.resolveClaudeVariant(row, collectSpecs(opts, settingsSpecs(row.projectPath))));
  return v ? { windowTokens: v.windowTokens, source: v.source } : null;
}

/**
 * `contextWindow` for a caller that must not block the main thread (the Flow tab's window hint, #826): the same
 * decision, with the settings files read through `fs.promises` (`settingsSpecsAsync`). No synchronous fs.
 */
async function contextWindowAsync(row, opts = {}) {
  if (!row || (!row.lastModel && !row.lastModelSpec)) return null;
  const v = modelWindows.applyReport(row, modelWindows.resolveClaudeVariant(row, collectSpecs(opts, await settingsSpecsAsync(row.projectPath))));
  // The model the window is about rides along: the Flow tab applies it to the checkpoints that ran on that model only (#852).
  return v ? { windowTokens: v.windowTokens, source: v.source, model: v.model, ...(v.reportedAt ? { reportedAt: v.reportedAt } : {}) } : null;
}

// ── The model a RESUME should launch on (#754) ───────────────────────────────────────────────────────
//
// The CLI restores the last assistant turn's model on a plain resume, but the app passes its own `--model`
// (the setting) and `ANTHROPIC_MODEL` outranks the restore too — so the session's own model is lost. This
// answers it: the model the session last ran on, or the `/model` the user typed after that turn (O7: the
// user's switch wins). Errored and zero-input turns and `<synthetic>` are never a model that ran (O8, D4).
//
// PERFORMANCE (binding): asked once, on the resume of one session. The transcript's end is read first — one
// async tail, at most MAX_TAIL_BYTES — because the row's `lastModel` folds a subagent's turns in too and the
// tail fold does not. The row's `lastModel` / `lastModelSpec` answer only when the tail yields no model (file
// missing or unreadable, or no main-chain assistant turn inside the window). The settings files come through
// `settingsSpecsAsync`. No synchronous fs on this path.
const LAUNCH_MODEL_ARG = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;   // what may reach `--model`: no whitespace, no `$`, no quote

/** The transcript file of a row, or null. Pure path work. */
function transcriptFileOf(row) {
  return row.filePath || resolveJsonlPath(_roots[0], row);
}

/** What the transcript's tail says, folded with the row where the tail is silent: `{ lastModel, lastModelSpec, lastInputTokens }`. */
async function lastModelOf(row) {
  const fromRow = { lastModel: row.lastModel || null, lastModelSpec: row.lastModelSpec || null, lastInputTokens: row.lastInputTokens || 0 };
  const file = transcriptFileOf(row);
  if (!file) return fromRow;
  let tail;
  try {
    tail = readModelFromTail((await readFileTailAsync(file, MAX_TAIL_BYTES)).text);
  } catch { return fromRow; }   // missing or unreadable: resume as before, or on the row's answer
  if (!tail.lastModel) return fromRow;
  // The `/model` the tail cannot see (typed before its window) still stands while it names the tail's model.
  const spec = tail.lastModelSpec
    || (row.lastModelSpec && modelWindows.specNamesModel(row.lastModelSpec, tail.lastModel) ? row.lastModelSpec : null);
  return { lastModel: tail.lastModel, lastModelSpec: spec, lastInputTokens: tail.lastInputTokens };
}

async function resumeLaunchOptions(row, ctx) {
  if (!row || typeof row !== 'object') return null;
  const seen = await lastModelOf(row);
  const projectPath = row.projectPath || (ctx && ctx.projectPath) || null;
  const specs = collectSpecs(
    { env: ctx && ctx.env, launchOptions: ctx && ctx.launchOptions },
    await settingsSpecsAsync(projectPath),
  );
  // O7: the user's `/model` switch wins. `/model default` is the CLI's own default, so it applies by itself;
  // a spec with no Claude window (`opusplan`) is passed through as typed, when the last turn is not another
  // provider's (a template's remap).
  const typed = seen.lastModelSpec ? String(seen.lastModelSpec).trim() : '';
  if (typed && /^default(\[1m\])?$/i.test(typed)) return null;
  const parsed = typed ? modelWindows.parseSpec(typed) : null;
  if (parsed && modelWindows.windowFor(parsed.model, false) == null && seen.lastModel
    && String(seen.lastModel).trim().toLowerCase().startsWith('claude-')) {
    if (!LAUNCH_MODEL_ARG.test(typed.replace(/\[1m\]$/i, ''))) return null;
    return { options: { model: typed }, label: typed, ...noticeField(resumeNotice(typed, typed, specs[0])) };
  }
  // The same decision `contextWindow` makes — model, and whether `[1m]` is in force.
  const decided = modelWindows.resolveClaudeVariant({ ...row, ...seen }, specs);
  if (!decided) return null;   // no model, or one that is not a `claude-*` id (a template's remap)
  const bare = decided.switched
    ? typed.replace(/\[1m\]$/i, '')
    : String(seen.lastModel).trim();
  // Suffix only where it buys a larger window than the bare spec AND the model offers the variant (the floor
  // branch can say "ran large" for a model with no `[1m]`); then the canonical id, which is what the variant
  // was measured on, rather than a dated one.
  const entry = modelWindows.WINDOWS[decided.model];
  const model = decided.oneM && !(entry && entry.oneM === null) ? `${decided.model}[1m]` : bare;
  if (!LAUNCH_MODEL_ARG.test(model.replace(/\[1m\]$/, ''))) return null;
  return { options: { model }, label: model, ...noticeField(resumeNotice(model, model, specs[0])) };
}

// Claude restores the last model itself on a plain resume (T1) — unless something outranks that restore: the
// `--model` sent, `ANTHROPIC_MODEL`, a `model` in the settings files (T1). The first of those, `specs[0]`, is what
// the launch would have run on without this hook; the notice is said only when it names another model (an alias
// of the same family, or the same id, is the same one) or another window (`[1m]`). Nothing to say otherwise.
const noticeField = (notice) => (notice ? { notice } : {});

function resumeNotice(model, label, wouldHaveRun) {
  const sent = typeof wouldHaveRun === 'string' ? wouldHaveRun.trim() : '';
  if (!sent) return undefined;
  const a = modelWindows.parseSpec(sent);
  const b = modelWindows.parseSpec(model);
  if (a && b && modelWindows.specNamesModel(sent, model) && a.oneM === b.oneM) return undefined;
  return `Resumed on ${label}, the model this session last used, instead of ${sent}`;
}

// Hoisted out of the descriptor so `sessionFlow` (spec 46) can call it without a self-reference.
function transcriptPathFor(row) {
  if (!row) return null;
  if (row.filePath) return row.filePath;
  return resolveJsonlPath(_roots[0], row);
}

// The models a launch form offers (#878), with the effort levels each takes: `./models.js` has the source and
// why. The probe starts the CLI without a shell, which on Windows needs the native `claude.exe`; an npm
// install's `claude.cmd` cannot be started that way, and then the cache and the aliases answer. The home
// variable comes along, so an isolated instance asks the account it is isolated to.
function listModels({ search } = {}) {
  const exe = findOnPath('claude');
  const startable = exe && (process.platform !== 'win32' || /\.(exe|com)$/i.test(exe)) ? exe : null;
  return require('./models').listModels({ exe: startable, env: { ...process.env, ...(cliHomeEnv() || {}) }, search });
}

// Where a scaffolded kind's first file goes when its directory is not there yet (#708): `./resources.js` makes the
// same joins its listing makes, from the store-override-resolved home.
const claudeDirFor = resources.createDirFor({ claudeHome });

module.exports = {
  id: 'claude',
  // #936: declined. Claude Code reports through OSC 7501 only after an answer to its query, which ConPTY drops (spec 05).
  programStatus: null,
  listModels,
  // Where this CLI publishes what changed (#528). The core knows none of these pages; it asks each
  // backend, and a backend without a public changelog simply declares nothing.
  changelogSource,
  cliHomeEnv,
  // #938: which of the user's global instructions a session of an ISOLATED instance sees; its setting is below.
  prepareIsolatedHome: globalInstructions.prepareIsolatedHome,
  // #927: a session of another account stops the CLI at a dialog nobody sees; the app asks first (`./session-owner.js`).
  resumeAccount: require('./session-owner').resumeAccount,
  // #935: an untrusted --add-dir stops terminal Claude at a question no hook reports; the app says it waits.
  startupPrompt: require('./startup-prompt').startupPrompt,
  supportsFork,
  supportsSubagents,
  // Lineage (#193): a forked Claude session names its origin (`forkedFrom`) in the head — the only
  // cross-session link Claude records on disk. A /clear records NO back-ref, so its (single-session) link
  // is written live by session-transitions, not here. Same-session compaction is not a lineage row.
  resolveLineage: (row) => (row && row.forkedFrom ? { lineageParentId: row.forkedFrom, lineageKind: 'fork' } : null),
  // What a session OPENED with, when that is all it has said so far (#229). A `/clear` re-keys onto a new
  // session (#223) whose transcript holds one line — the command itself — so the row that replaces the
  // cleared one would be titled after the command that ended its predecessor. The core asks this hook and
  // hands the answer to the renderer, which borrows the continued session's name while it stands; the
  // grammar behind it is Claude's transcript format and does not leave this folder.
  openedWithCommand: (row) => readerOpenedWithCommand(row && row.summary) || null,
  // Which context window a stored row's last turn ran against (#620) — see `contextWindow` above.
  contextWindow,
  // The same answer without a synchronous read, for the Flow tab's request path (#826).
  contextWindowAsync,
  // Where a session with these launch options compacts by itself (#957), null without a fixed size.
  compactionPoint: modelWindows.compactionPoint,
  // What a hook payload says about the window, kept by the core and handed back as `row.reportedWindow` (#931).
  readContextReport: modelWindows.readContextReport,
  // The launch option a RESUME of this session should carry (#754), as `{ options: { <key>: value }, label }`
  // or `null`. The core asks it ONCE, on the resume of one session — never in a scan, the index or a list —
  // and awaits it with a short timeout; a throw, a timeout or `null` launches exactly as before. So a real
  // answer may do one bounded ASYNCHRONOUS read of that session's own transcript, and nothing synchronous:
  // a hook reads a file only through `readFileTailAsync` (`../file-store.js`) — never `readFileTail` or any
  // other sync fs call, which `test/backend-parity.test.js` refuses in a hook's source. `ctx.env` is the
  // layered additions of the launch, as for `contextWindow`. The `options` patch is applied as a UNIT (dropped
  // whole when the user's per-launch override sets any of its keys); a `null` value clears that key.
  resumeLaunchOptions,
  // The conversation as neutral messages (#507): `{ messages: [{ role, text, at?, tools? }], partial } | null`.
  // Grammar only — the core groups turns and applies every cap. One bounded async tail read, no sync fs.
  readTurnDigest: (row, opts) => (row ? require('./turn-digest').readTurnDigest(transcriptFileOf(row), { ...opts, subagent: !!row.parentSessionId }) : null),
  projectTrust,
  projectMeta,
  rewriteProjectPath,
  deleteSessions,
  // Where this row's transcript lives when the row carries no `filePath` (#211). Claude reconstructs it
  // from folder + session id over its own store roots, so the Projects admin no longer passes PROJECTS_DIR
  // in. A file backend just hands back row.filePath; Claude is the one that reconstructs, so it owns this.
  transcriptPathFor,
  // --- The subagent seam (#235) ---------------------------------------------------------------
  // #230 declared THAT Claude has subagents; these three say HOW they are found, named and described,
  // so the core stops walking `<folder>/<parent>/subagents/` and stops minting `sub:<parent>:<agent>`
  // itself. A backend that declares supportsSubagents: false implements none of them and is never
  // asked. Everything Claude-shaped about a subagent now lives in this folder.
  //
  // The core owns the spawn/complete STATE MACHINE (mtime stability, bootstrap quiet, reopen, GC —
  // session-transitions.js); this hook only reports what exists right now.
  // `opts.folderPath` is the session's directory in this backend's store, passed because the caller
  // already resolved it; a backend that keeps no such directory ignores it.
  //
  // `null` and `[]` MEAN DIFFERENT THINGS and the core acts on the difference: `null` = "nothing to
  // watch here yet" (Claude: the subagents directory does not exist), `[]` = "watched, currently
  // empty". Only the second one starts the bootstrap bookkeeping, which is what makes the NEXT file
  // to appear a real spawn instead of a silently-recorded leftover (#122).
  listSubagents: (parentSessionId, opts) => {
    const base = (opts && opts.folderPath) || (_roots[0] ? path.join(_roots[0], (opts && opts.folder) || '') : null);
    if (!base || !parentSessionId) return null;
    const dir = path.join(base, parentSessionId, 'subagents');
    let files;
    try { files = fs.readdirSync(dir); } catch { return null; }   // not spawned yet — normal, not an error
    const out = [];
    for (const file of files) {
      const m = file.match(/^agent-(.+)\.jsonl$/);
      if (!m) continue;
      let stat;
      try { stat = fs.statSync(path.join(dir, file)); } catch { continue; }
      out.push({ agentId: m[1], mtimeMs: stat.mtimeMs });
    }
    return out;
  },
  // Claude writes `<transcript>.meta.json` beside the agent file. The core needs the type and the
  // description for the spawn event and knows neither the sidecar nor its name.
  subagentMeta: (parentSessionId, agentId, opts) => {
    const base = (opts && opts.folderPath) || (_roots[0] ? path.join(_roots[0], (opts && opts.folder) || '') : null);
    if (!base || !parentSessionId || !agentId) return null;
    const file = path.join(base, parentSessionId, 'subagents', `agent-${agentId}.jsonl`);
    const meta = readSubagentMeta(file);
    return meta ? { subagentType: meta.agentType || null, description: meta.description || null } : null;
  },
  // The row id a subagent is cached under. `sub:<parent>:<agent>` is CLAUDE's shape — the core used to
  // concatenate it by hand, which silently made it the universal one.
  subagentSessionId,
  // --- Live re-identification (#223) -----------------------------------------------------------
  // A backend that can tell us, mid-flight, that a running terminal moved to a NEW session id declares
  // this hook; one that cannot simply does not, and the core keeps its conservative rule. It is NOT
  // "detect /clear": Codex's `/new` is the same shape and would implement it differently.
  //
  // The core hands the terminal's tag and the URLs its ingest listens on; the backend answers with what
  // its launch needs (extra argv, and anything to clean up afterwards). Claude writes a per-spawn settings
  // file registering a SessionEnd:clear hook (which session ENDED, #223) and, on ordinary turn events, a
  // "this terminal IS that session" post (#303) — see live-binding.js for what was measured for each.
  supportsLiveRebinding: true,
  // Per-spawn MCP injection (spec 34, plan 789): a 0600 `--mcp-config` file per spawn, removed on release.
  // The app's own bridge stays on `--ide`; this carries a project's external servers. See `./mcp-inject.js`.
  providesMcpInjection: true,
  acceptsMcpTransports: ['stdio', 'http'],
  buildMcpInjection: mcpInject.buildMcpInjection,
  releaseMcpInjection: mcpInject.releaseMcpInjection,
  // Per-spawn MCP prune (spec 36): `--strict-mcp-config`, see `./mcp-prune.js`.
  providesMcpPrune: true,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  mcpReload: () => null,
  // Not a review target (spec 39): a review runs on a pipe, and Claude's pipe driver is claude-native.
  reviewProfile: () => null,
  // Not a task target (spec 41 E4): a task runs on a pipe, and Claude's pipe driver is claude-native.
  taskProfile: () => null,
  // No idle maintenance (spec 45 E2): a terminal has no way in that cannot race the composer; the pipe driver is claude-native.
  idleMaintenance: () => null,
  // The session's flow (spec 46, #826). `sessionFlow` is the cheap main-side half: the transcript path comes from
  // `transcriptPathFor`, which joins strings and touches no disk. `readSessionFlow` is the worker-side half (async: it
  // streams the file); its module is required here, on first use, so the registry loads no reader. Both halves take their
  // capabilities from `flow-capabilities.js`, so they cannot disagree.
  sessionFlow: (row) => {
    const hook = require('../flow-hook');
    const answer = require('./flow-capabilities');
    const file = row && transcriptPathFor(row);
    const out = hook.singleFileFlowAnswer(row, file, { capabilities: answer.CAPABILITIES, limitations: answer.LIMITATIONS });
    // The session's subagents sit beside the transcript as `<transcript without .jsonl>/subagents/agent-<id>.jsonl`. Only the
    // directory is named here (string joins, no fs): the reader lists it asynchronously in the worker.
    if (out && out.sources.length && typeof file === 'string' && file.endsWith('.jsonl')) {
      out.sources.push({ sourceId: 'subagents', role: 'subagents-dir', laneHint: 'agents', file: file.slice(0, -'.jsonl'.length) + path.sep + 'subagents' });
    }
    return out;
  },
  readSessionFlow: (sources, opts) => require('./flow-reader').readSessionFlow(sources, opts),
  buildMcpPrune: mcpPrune.buildMcpPrune,
  // What a project's external MCP servers get through this backend (spec 36): stdio and http, and an entry
  // with a `cwd` is declined (Claude has no per-server cwd). Pinned against the emitter by test/external-mcp-takes.test.js.
  externalMcpTakes: { transports: ['stdio', 'http'], cwd: false },

  // Does the CLI still owe a turn? (#495) Claude fires `UserPromptSubmit` when a prompt is ENQUEUED, so
  // a `Stop` can arrive after that busy edge and overwrite it while a queued prompt is still waiting to
  // run — and the turn it then starts announces nothing, because its event was already spent. The queue
  // is in the transcript; `turn-queue.js` is what reads it, and the core holds the signal on the answer.
  readTurnQueue: (transcriptPath, sinceMs) => require('./turn-queue').readTurnQueue(transcriptPath, sinceMs),
  // Which hooks the file may name depends on the installed CLI (#937), so the answer is a promise. `probe: false` asks no CLI and
  // answers at once, for the flag audit (`scripts/managed-flags.js`).
  buildLiveBinding: ({ dir, tag, url, sessionUrl, log, probe = true } = {}) => {
    if (!dir || !tag || !url) return null;
    const bind = (interrupt) => {
      const file = liveBinding.writeBindingSettings({ dir, tag, url, sessionUrl, interrupt, log });
      return file ? { args: ['--settings', file], cleanup: file } : null;
    };
    return probe === false ? bind(false) : liveBinding.knowsInterrupt().catch(() => false).then(bind);
  },
  readBindSignal: liveBinding.readBindSignal,
  releaseLiveBinding: (cleanup, log) => liveBinding.removeBindingSettings(cleanup, log),
  // --- Is a live process already holding this session? (#172) -----------------------------------
  //
  // Claude refuses to open a session twice and says so by dying, so a resume the app could never
  // perform used to be offered like any other. Only the CLI knows what is running; `claude agents
  // --json` is where it says it, and live-agents.js owns the calling, the cache and the two entry
  // shapes.
  //
  // TWO hooks, not one, and the split is the whole point: `liveOwnersCached` never spawns anything, so
  // the spawn path can ask it on the click for free and simply learn nothing when the answer is cold.
  // `refreshLiveOwners` is the one that costs a child process, and only the poller calls it.
  //
  // A backend that cannot answer this declares neither, and the core keeps today's behaviour for it —
  // whether Codex, Hermes or Pi have the same conflict is unmeasured, and a guessed `null` would be a
  // claim rather than an answer.
  //
  // THE HOME GOES WITH IT. This spawns the CLI from the MAIN process, which — unlike a session's PTY —
  // never carries `CLAUDE_CONFIG_DIR`, so without the merge below an isolated instance would ask the
  // user's REAL Claude what is running and report those sessions as its own. Same failure as composing a
  // path from `os.homedir()` (#241), one layer along: a child process that inherits the wrong home.
  // Resolved per call, because `cliHomeEnv()` reads the override at call time.
  liveOwnersCached: () => liveAgents.peek(),
  refreshLiveOwners: () => liveAgents.refresh({
    bin: findOnPath('claude') || 'claude',
    env: { ...process.env, ...(cliHomeEnv() || {}) },
  }),
  /**
   * WHICH process may be stopped to free this session (#607).
   *
   * A third hook rather than a flag, because "may this owner be ended" is a question only the CLI's own
   * process model can answer, and the core may not learn one. It answers a pid or `null`; the core does
   * the killing, so nothing about `taskkill` lives in a backend folder.
   *
   * IT IS THE REPORTED PID AND NOTHING ELSE. That pid is the leaf of a chain — `claude daemon run`
   * spawns a `--bg-pty-host`, which spawns the process that holds the session — and the temptation is to
   * walk up it and take the daemon. Measured, that is both unnecessary and unsafe: killing the leaf took
   * the host and the daemon with it (a `--origin transient` daemon belongs to one agent and exits when it
   * has none), the session left `claude agents --json` immediately, and the other background agents were
   * untouched. Walking parents would have found a daemon that, in another shape, hosts sessions the user
   * never asked about.
   *
   * An entry without a pid answers `null` — there is nothing to name, so nothing is offered. That is the
   * honest gap, not a reason to guess at the daemon.
   */
  liveOwnerStopTarget: (owner) => (owner && Number.isInteger(owner.pid) && owner.pid > 0 ? owner.pid : null),
  // Where Claude keeps its plan documents (#227) — the Plans tab reads every launchable backend's plansDir
  // and shows nothing for a backend that has none. ~/.claude/plans, or the isolated home under a demo run.
  /**
   * Where Claude keeps its plan documents.
   *
   * Global (no scope, or no `projectPath`): `~/.claude/plans`, or the isolated home under a demo run.
   *
   * Per project (#450): Claude has an undocumented `plansDirectory` setting — *"custom directory for plan
   * files, relative to project root"* — and a project that sets it writes its plans THERE, not into the
   * home. Without answering for a scope, pointing Claude at a project directory would hide those plans
   * from the list that is supposed to show them. The setting is read from the project's own Claude
   * settings, because that is where Claude reads it from; `null` means this project adds nothing beyond
   * the global store.
   *
   * Not verified against Claude's own three refusals (outside the root, a symlink component, a realpath
   * mismatch) — that is the point of listing what is actually on disk rather than what the setting
   * promises. A directory the setting names and Claude declined to use is simply empty here.
   */
  plansDir: (scope) => {
    const projectPath = scope && scope.projectPath;
    if (!projectPath) return path.join(claudeHome(), 'plans');
    const configured = resources.projectPlansDirectory(projectPath);
    return configured ? path.resolve(projectPath, configured) : null;
  },
  /**
   * Where Claude keeps handoff packets inside a project (#468).
   *
   * Not a CLI feature: the handoff skills that ship with Claude write markdown into `.claude/handoffs`,
   * and Switchboard reads it rather than insisting the packets move. Project-scoped only — a handoff
   * belongs to the work it hands over, and there is no global pile of them.
   *
   * Declared here rather than listed in the core's default directories, for the reason every path in this
   * file is: `.claude/` is Claude's folder, and a core that spells it has learned one backend's layout.
   */
  handoffDirs: (scope) => {
    const projectPath = scope && scope.projectPath;
    return projectPath ? [path.join(projectPath, '.claude', 'handoffs')] : [];
  },
  /**
   * What it would take to point Claude at this project's plans directory (#450).
   *
   * Claude reads `plansDirectory` from the project's own settings, so the file to change and its format
   * are Claude's business rather than the core's — the core asks, collects the answers from every backend
   * that has one, and shows them before anything is written.
   *
   * `shared` chooses between the file a project normally commits and the one that stays on this machine.
   * Both are real answers: a team convention belongs in the first, a personal preference in the second,
   * and the caller is the one who knows which this is.
   *
   * Returns the whole file as it would become, not a patch. Everything already in it is preserved — this
   * is someone else's configuration and only the one key is ours.
   */
  planDirSetup: ({ projectPath, planDir, shared }) => {
    if (!projectPath || !planDir) return null;
    const file = path.join(projectPath, '.claude', shared ? 'settings.json' : 'settings.local.json');
    let before = null;
    let current = {};
    try {
      if (fs.existsSync(file)) {
        before = fs.readFileSync(file, 'utf8');
        current = JSON.parse(before) || {};
      }
    } catch {
      return { ok: false, error: path.basename(file) + ' is not readable as JSON, so it is not ours to overwrite.' };
    }
    const already = typeof current.plansDirectory === 'string' ? current.plansDirectory.trim() : '';
    const notes = [];
    if (already && already !== planDir) {
      notes.push('already points at "' + already + '"; applying replaces that.');
    }
    return {
      ok: true,
      file,
      before,
      after: JSON.stringify({ ...current, plansDirectory: planDir }, null, 2) + '\n',
      unchanged: already === planDir,
      notes,
    };
  },
  // How one of THIS backend's plan files is referred to in its sessions (#449). A plan document carries no
  // project of its own — the session that wrote it does, and it records the plan under this reference.
  // Claude's is the filename without its extension: the same generated slug the session line carries.
  //
  // Optional, and it belongs to whoever declares `plansDir` — a backend with no plans store has nothing to
  // name. The core does the lookup and never learns what the string means, which is what keeps a slug from
  // becoming a Claude-ism in the middle of the Plans list.
  planRef: (filePath) => path.basename(filePath || '').replace(/\.md$/i, '') || null,
  // The memory / instruction files Claude exposes for one scope (#227). Global = its home-level files; a
  // project = its store-side .md files (per store folder — legacy encodings mean several, plus the
  // canonical encoded name so a not-yet-indexed project still resolves) and the project-root CLAUDE.md (.claude/CLAUDE.md or AGENTS.md without one, #777, #785) +
  // .claude dirs. Each source is display-ready; the neutral Plans/Memory module scans/stats them and never
  // hardcodes ~/.claude itself.
  /**
   * How Claude is asked to run one of its skills (#462).
   *
   * MEASURED, not read out of a help text: typing `/git-com` into a running session offers
   * `/git-commit` with the skill's own description and a `(user)` marker, so a skill IS a slash command
   * here and the command is the skill's directory name.
   *
   * A plugin's skill is `/<plugin>:<skill>` (#463), and the plugin half comes off the SOURCE its
   * listing entry carries — `plugin-skills:<plugin>` — never off the directory it was cached in, which
   * is named after the marketplace rather than after the plugin.
   */
  skillInvocation: ({ name, source }) => {
    if (!name) return null;
    const plugin = plugins.pluginFromSource(source);
    return plugin ? `/${plugin}:${name}` : '/' + name;
  },
  listResources: resources.createListResources({ claudeHome }),
  // #964: what of all that reaches a session's context, when, and up to which size. See `./context-files.js`.
  contextFiles: require('./context-files').createContextFiles({
    claudeHome,
    storeDirOf: (projectPath) => path.join(_roots[0], encodeProjectPath(projectPath)),
    modelSpecs: (model, configured) => collectSpecs({ launchOptions: { model } }, configured),
    settingsFiles,
    listPlugins: ({ projectPath }) => ({ plugins: plugins.listInstalledPlugins(claudeHome(), projectPath || null) }),
  }),
  // #803: every installed plugin that applies here, switched on or not, with the settings' state — the
  // Plugins manager's row. The install record and the scope rule are `./plugins.js`'s, read from the
  // isolated home like every other reader here.
  listPlugins: ({ projectPath } = {}) => ({ ok: true, plugins: plugins.listInstalledPlugins(claudeHome(), projectPath || null) }),
  // #803: Claude reports no apps of its own; a claude.ai connector is a live session's MCP status, not an
  // install this file can read.
  listApps: null,
  // What another backend may take over from this one (#632) — "Resources from: Claude" on a Pi session.
  //
  // `sources` names the listing entries by their `source`, so a plugin's skills (`plugin-skills:<name>`)
  // stay out without the core knowing what a plugin is: they tend to lean on tools and MCP servers the
  // other CLI does not have (owner decision E5, later). Agents are left to #639.
  //
  // `commandDialect` is DATA, not code, because the expansion runs inside the other CLI's process, where
  // no descriptor function can be called. It describes what a command file of Claude's means beyond plain
  // text, and a target that expands commands itself reads it:
  //   - `$ARGUMENTS` is everything typed after the command, `$1`, `$2`, … one word each;
  //   - `` !`cmd` `` is replaced by the command's output — but Claude runs it ONLY when the file's
  //     `allowed-tools` frontmatter permits a `Bash(…)` call covering it, and so must the target (O4).
  //     An entry is the bare tool (anything), `Bash(<prefix>:*)` (the command or the command followed by
  //     arguments), a pattern with `*` standing for any run of characters, or the exact command;
  //   - `@path` is replaced by that file's content, relative to the project;
  //   - a file in a subdirectory keeps its own name — the folder only labels it (`commands/fe/x.md` is
  //     `/x`, described as "(fe)"), and `description` / `argument-hint` describe it.
  //
  // `agentDialect` (#639) is the same kind of data for an agent file (`agents/*.md`), read by a target that
  // runs agents itself:
  //   - `tools` lists what the agent may use, `disallowedTools` what it may not; either entry may carry an
  //     argument in parentheses (`Bash(git:*)`), which RESTRICTS the tool — a target that cannot enforce
  //     the restriction must drop the entry rather than hand out the unrestricted tool;
  //   - `toolWords` maps each tool name onto the neutral vocabulary (`../tool-vocabulary.js`), never onto
  //     another CLI's names; a name not in it has no counterpart elsewhere (`WebFetch`, `Task`, `mcp__…`);
  //   - an agent with no `tools` line may use every tool; `model: inherit` means the calling session's model.
  sharedResources: {
    sources: ['skills-directory', 'project-skills', 'commands-directory', 'project-commands', 'agents-directory', 'project-agents'],
    agentDialect: {
      toolsKey: 'tools',
      disallowedToolsKey: 'disallowedTools',
      modelKey: 'model',
      inheritModel: 'inherit',
      argumentOpen: '(',
      argumentClose: ')',
      toolWords: AGENT_TOOL_WORDS,
    },
    // `hookDialect` (#635) is the same kind of data for a hook COMMAND: what this CLI puts on its standard
    // input when it runs one. A hook the user already wrote reads exactly these keys, so a target that runs
    // it has to hand it exactly this shape — a neutral payload would be a takeover that breaks every hook
    // it takes over, which is not one (owner decision H8).
    //   - `eventKey` carries this CLI's OWN name for the moment, because that is what a hook switches on;
    //     `eventNames` maps the neutral words back to those names, and is the inverse of what
    //     `./hooks-config.js` reads. One direction per side: the source's reader turns names into words,
    //     this turns words back into names for the payload.
    //   - the tool keys are filled only for a tool moment, and left out otherwise, as this CLI does.
    //   - `cwdKey` and `sessionKey` are the session's own, filled by the target from what it knows.
    hookDialect: {
      eventKey: 'hook_event_name',
      eventNames: { 'session-start': 'SessionStart', 'tool-finished': 'PostToolUse', 'agent-idle': 'Stop' },
      sessionKey: 'session_id',
      cwdKey: 'cwd',
      toolNameKey: 'tool_name',
      toolInputKey: 'tool_input',
      toolResponseKey: 'tool_response',
    },
    commandDialect: {
      allArguments: '$ARGUMENTS',
      positionalArguments: true,
      inlineShell: { open: '!`', close: '`', permissionKey: 'allowed-tools', tool: 'Bash', prefixSuffix: ':*', wildcard: '*' },
      fileReference: '@',
      subdirectories: 'label',
      descriptionKey: 'description',
      argumentHintKey: 'argument-hint',
    },
  },
  // The MCP servers another backend may take over (#633). Not a `sources` row: a server is an entry in a
  // config file, not a directory, and reading Claude's three places for them — with the approval a
  // `.mcp.json` server needs — is this folder's logic. Neutral rows, `./mcp-servers.js` says which.
  listSharedMcpServers: mcpServers.createListSharedMcpServers({ claudeHome }),
  // The hooks another backend may take over (#635). A config entry like an MCP server, so the same shape:
  // this folder reads Claude's settings files and answers neutral rows, and the tool names in a matcher go
  // through the SAME table the agent dialect declares rather than a second copy.
  listSharedHooks: hooksConfig.createListSharedHooks({ claudeHome, toolWords: () => AGENT_TOOL_WORDS }),
  // One level into a listed directory (#440) — the shared walker, this backend's rules.
  expandResource: resources.expandResource,
  // What the app may write back (#441). Markdown for skills, commands, agents and instruction files;
  // JSON for the settings files it already lists. Deliberately nothing executable: Claude's hooks are
  // commands, and an editor over those is a different feature with a different conversation.
  resourceEditing: { extensions: ['.md', '.markdown', '.json'] },
  // What the app may CREATE, and where (#441). A scaffold is offered only for a directory the listing
  // already names, and `sources` is what ties the two together — the same key `expandResource` reads,
  // so a new directory in the listing cannot silently become a create target.
  resourceScaffolds: [
    { kind: 'skill', layout: 'dir', entryFile: 'SKILL.md', sources: ['skills-directory', 'project-skills'],
      dirFor: (q) => claudeDirFor({ ...q, kind: 'skill' }),
      template: (name) => `---
name: ${name}
description: 
---

` },
    { kind: 'command', layout: 'file', ext: '.md', sources: ['commands-directory', 'project-commands'],
      dirFor: (q) => claudeDirFor({ ...q, kind: 'command' }),
      template: (name) => `# /${name}

` },
    { kind: 'agent', layout: 'file', ext: '.md', sources: ['agents-directory', 'project-agents'],
      dirFor: (q) => claudeDirFor({ ...q, kind: 'agent' }),
      template: (name) => `---
name: ${name}
description: 
---

` },
  ],
  memorySources: (scope) => {
    scope = scope || {};
    if (!scope.projectPath) {
      return [{ kind: 'dir', path: claudeHome(), displayPath: '~/.claude', source: 'claude-home' }];
    }
    const projectPath = scope.projectPath;
    const short = projectShortName(projectPath);
    const out = [];
    const folders = new Set(scope.storeFolders || []);
    folders.add(encodeProjectPath(projectPath));
    for (const folder of folders) {
      const fp = path.join(_roots[0], folder);
      out.push({ kind: 'dir', path: fp, displayPath: '~/.claude', source: 'claude-home' });
      out.push({ kind: 'dir', path: path.join(fp, 'memory'), displayPath: '~/.claude', source: 'claude-home' });
    }
    // CLAUDE.md, else .claude/CLAUDE.md, else the AGENTS.md Claude reads in their place (#777, #785).
    const instructions = resources.projectInstructionsFile(projectPath);
    const inDotClaude = instructions === path.join(projectPath, '.claude', 'CLAUDE.md');
    out.push({ kind: 'file', path: instructions, displayPath: short + (inDotClaude ? '/.claude/' : '/'), source: 'project' });
    out.push({ kind: 'dir', path: path.join(projectPath, '.claude'), displayPath: short + '/.claude/', source: 'project' });
    out.push({ kind: 'dir', path: path.join(projectPath, '.claude', 'commands'), displayPath: short + '/.claude/commands/', source: 'project' });
    return out;
  },
  // Claude's parser lives in session-reader.js (it predates the backend registry); its version rides
  // on the descriptor like every other backend's, so the scan's staleness gate (#152) is one rule for
  // all of them and not a special case for the default backend.
  PARSER_SCHEMA_VERSION: readerVersion,
  // How another agent can READ this session's transcript (the 'new session reads the old one' handoff
  // route). 'file' = it is a file on disk, hand over the path. 'export' = it lives in a store with no
  // file (Hermes), so Switchboard writes it out first. Declare it; do not let the code guess.
  transcriptAccess: 'file',
  // What the message history viewer draws for this transcript (#705): the lines Claude injects under the
  // user's role — a task's end, a subagent's report, a slash command's markup and output — as the neutral
  // entries the conversation view draws for them. `./transcript-view.js` holds the one derivation.
  normalizeTranscriptEntries: transcriptView.normalizeTranscriptEntries,
  label: 'Claude Code',
  // The one-line blurb the Backends settings list shows under the label (#212). It lived in
  // backends-panel.js as a map keyed by backend id — five id literals in a file that must name no
  // backend, and the only thing a new backend still had to add to the RENDERER to look finished.
  //
  // It used to read "Anthropic — the default backend, always available", and both halves had stopped
  // being true: Claude can be switched off (#162), and the default launch target is whichever backend
  // the user picked. Say what the CLI IS, like every sibling does; what it is TO THIS INSTALL is the
  // list's job, and the list already shows it (the toggle, the "default" pill).
  description: "Anthropic's terminal coding agent.",
  tier: 1,
  axis: null,        // default backend, no axis
  status: 'ready',
  monogram: 'C',
  colour: 'claude',
  // RE-MEASURED against 2.1.261 (#558), which is the only way this line is allowed to change. The old
  // justification was "its TUI pages its own history, and it runs on the ALTERNATE screen where xterm
  // has no scrollback". Half of that is simply not true any more: the bare keys move to the start and
  // end of the CURRENT line — Home and End, not navigation — so there is no history paging here to
  // protect. In a three-line composer they go to the start of the current line, not of the prompt.
  //
  // The other half is not a property of the CLI at all — it has TWO renderers, and which one is running
  // is not ours to predict:
  //
  //   fullscreen  draws on the ALTERNATE screen like vim. The conversation is not in xterm's scrollback,
  //               and PageUp/PageDown are the CLI's OWN documented scroll keys there (half a screen).
  //   classic     draws inline on the NORMAL buffer, so the conversation IS xterm's scrollback and the
  //               bare keys land on the input line instead.
  //
  // Which one starts is decided by the `tui` setting, two env vars, and — this is the part that moves
  // under a running app — an automatic fallback: after two fullscreen sessions fail to start, the CLI
  // switches that machine to classic until it is updated or told `/tui fullscreen`. It records that in
  // its own config and `/tui` reports it. Measured here on one machine, one version, one afternoon:
  // four long-running sessions on `normal` with 226-2470 lines of scrollback and a fresh one on
  // `alternate` with `baseY: 0`, the fallback having been recorded a few minutes earlier.
  //
  // So a STATIC declaration cannot answer it, and getting it wrong is not a small miss in either
  // direction: on the alternate screen these keys are the CLI's own scrolling, and swallowing them
  // would take away the only way a fullscreen user pages their conversation — the #410 mistake again,
  // in a new disguise. This declares what we do when the conversation is in OUR scrollback;
  // `renderer/terminal/page-key-routing.js` asks the live buffer which of the two is true right now.
  //
  // What #410 got wrong was intercepting the key for EVERY session on the assumption that Claude was
  // the odd one out. The seam it built is right and stays; only this answer changed, and it changed
  // from a measurement. The cost is named in #558: the CLI ignores `ESC[H`, so on the normal buffer
  // PageUp was the only key reaching the start of a line — an alias that looks accidental (`ESC[1~` is
  // Home, `ESC[5~` is PageUp) and appears nowhere in its changelog.
  pageKeyTarget: 'viewport',
  // What Shift+Enter has to send for Claude's composer to insert a newline instead of submitting (#493).
  // MEASURED in a live session: it reads the kitty keyboard protocol, so CSI 13;2u is a Shift+Enter to it.
  // This is the sequence the app sent to every backend before #493, and the one backend it was right for.
  newlineKeySequence: '\x1b[13;2u',
  // Which environment-variable family this CLI reads its endpoint from (#212), or nothing if it has
  // none. An Axis-A template pointed at a third-party endpoint (DeepSeek, GLM, OpenRouter) works by
  // setting ANTHROPIC_* variables, so the profile editor offers its Endpoint fields only on a base that
  // reads them: on a Codex template they would be two boxes writing variables Codex never looks at —
  // a control that lies. The editor used to decide this with `baseId === 'claude'`; it now asks the
  // descriptor, so a future Anthropic-compatible CLI opts in by declaring the same family.
  endpointEnv: 'anthropic',
  // Which artwork the renderer draws (#212). backend-icons.js keys its ART map the same way it keys
  // COLOURS and MONOGRAMS, so declaring the slug is all it takes — the launch popover used to carry
  // Anthropic's logo as a raw SVG string emitted only when the id read `claude`. A backend that names
  // no icon simply gets the monogram badge, which is still the norm.
  icon: 'anthropic',
  // What this backend can do, row by row, for the capability matrix (#439). Declared rather than
  // derived: nearly every hook exists on every backend, several of them in order to decline, so
  // presence says a backend answered the question and not what it answered. `limited` carries the
  // note explaining which half is missing; `src/backends/capabilities.js` holds the catalog.
  // Spec 47 (#870): the parser reads the session's edits, commits and pushes into `row.changes` (`./change-events.js`).
  reportsChanges: true,
  // The parser reports the session's text per turn into `row.searchTurns` (#951, `../turn-text.js`).
  reportsTurns: true,
  // What to keep of the search text from before #951 where only that is left (the transcript is gone).
  keepOldSearchText: (text) => require('./turn-digest').dropPrinted(text),
  // Spec 48 (#877): measured (T1) input 4 against cache read 39 289, so the cache is reported apart. Claude's parser writes no
  // `costStatus`, so no status is settled and a cost is an estimate.
  cacheAccounting: 'additive',
  costSettled: () => false,
  // Spec 48 V11 (#883): the usage answer carries `resetsAt` and `windowMinutes` on each window bucket (usage.js).
  reportsUsageWindows: true,
  capabilities: {
    fork: 'yes',
    deleteSessions: 'yes',
    moveProject: 'yes',
    transcriptHandoff: 'yes',
    lineage: 'yes',
    modelList: 'yes',
    endpoint: 'yes',
    projectTrust: 'yes',
    subagentSessions: 'yes',
    liveOwners: 'yes',
    stopLiveOwner: 'yes',
    liveRebinding: 'yes',
    queuedTurn: 'yes',
    quota: 'yes',
    resourceDiscovery: 'yes',
    contextFiles: { state: 'limited', note: 'files that claudeMdExcludes switches off are counted as if they loaded' },
    resourceDepth: 'yes',
    resourceWrite: 'yes',
    skillInvoke: 'yes',
    resourcesFrom: { state: 'no', note: 'it offers its skills, commands, agents and MCP servers to another CLI; it takes none over' },
    planDirSetting: 'yes',
    plans: 'yes',
    projectConfig: 'yes',
    // `limited` (#620): the transcript never says `[1m]`, and for a model whose 1M window is opt-in
    // (Sonnet 4.5/4.6, Opus 4.6) a session with no `[1m]` spec anywhere reads as its base window.
    contextFill: { state: 'limited', note: 'a model whose 1M window is opt-in reads as 200k unless [1m] is named in /model, the launch model, ANTHROPIC_MODEL or its settings' },
    resumeModel: 'yes',
    turnDigest: 'yes',
    mcpInject: { state: 'yes', note: 'passes a project\'s external servers in a per-session --mcp-config file, and the app\'s own discovery group there when discoveryTools is on (diffs still travel over --ide); a live Claude lists and calls both (spec 36, spec 37 M1)' },
    mcpPrune: { state: 'yes', note: 'drops every server not given by Switchboard (--strict-mcp-config): the user\'s own servers, a project .mcp.json, plugin servers and claude.ai connectors' },
    mcpReload: { state: 'no', note: 'declines; a terminal session has no control channel to add or drop servers while it runs (claude-native has one)' },
    review: { state: 'no', note: 'a review runs on a pipe; this CLI\'s pipe driver is claude-native' },
    task: { state: 'no', note: 'a task runs on a pipe, and the pipe driver of this CLI is claude-native' },
    idleMaintenance: { state: 'no', note: 'it needs a pipe, and the pipe driver of this CLI is claude-native' },
    sessionFlow: { state: 'limited', note: 'a main lane and one lane per subagent, with steps, instruction files and context checkpoints; a background subagent never shows its end, risk marks are a built-in pattern list on the shell tools (heuristic) plus the permission mode and blocked or denied calls, and approvals are not read; the window comes from the session settings first, the model name is the fallback (spec 46)' },
    usageWindows: 'yes',
    restoreFiles: { state: 'no', note: 'not offered here for a terminal session; type /rewind in it' },
    sessionChanges: { state: 'yes', note: 'edits by file, commits and pushes from the shell output; a command whose output hides the git lines (piped through tail) yields no commit; a subagent is its own row' },
    // `limited`, not `yes`: the bare keys page whenever xterm holds the scrollback, and this CLI is not
    // always on that buffer (#558). A bare yes would assert a capability the descriptor itself says it
    // cannot predict — which is what the third state is for.
    viewportPaging: { state: 'limited', note: 'only while the CLI is on the normal buffer; on the alternate screen there is no scrollback to page and the keys go to its TUI' },
  },
  configFields,
  buildLaunch,
  // The first prompt on the command line (#888), appended by the core after everything else on a fresh launch, so the
  // CLI shows its own start-up screens first and sends the prompt after them.
  // Claude: `claude [options] [prompt]`, interactive; behind `--`, so a text that starts with `-` stays a prompt.
  // Measured (#888, Claude Code 2.1.330, through the Git Bash shell path): the trust question came first and the prompt
  // after it, byte for byte with quotes, `$HOME`, backticks, `%PATH%`, a backslash and a line break.
  initialPromptArgs: (text) => ['--', String(text)],
  discoverSessions,
  parseSession,
  parseSessionIncremental,
  // Raw readers the core pulls off the descriptor (session-cache.js drives Claude's dedicated scan
  // through these instead of importing the format modules directly — #188).
  readSessionFile,
  readSessionFileIncremental,
  enumerateSessionFiles,
  resolveJsonlPath,
  // subagentSessionId + the subagent hooks are declared with the rest of the subagent seam above (#235).
  readFolderSessions,
  watchTargets,
  deriveState: null, // Claude state comes from session-transitions folder-watch, not a per-event fn
  setRoots,          // main.js/tests point this at the real/ fixture projects dir
  _roots: () => _roots.slice(),
  // Usage capability (#191). `live: true` — the figure is fetched from the API on every poll, so the bar
  // shows it without an "as of" caveat. Only the declaration crosses IPC; `fetch` stays in main.
  usage: {
    live: true,
    fetch: () => require('./usage').fetchUsage(),
  },
  // Integrations capability (#212). Extras that belong to THIS backend but are NOT launch options: they
  // reach no argv and no env, so they are not configFields — yet they are not generic app settings
  // either. The attention hook patches Claude's OWN ~/.claude/settings.json and applies to every Claude
  // session, including ones Switchboard never started. It is Claude's, so Claude declares it; a backend
  // that has no such extras declares nothing and its gear page shows no Integrations section.
  //
  // Like `usage`, only the DECLARATION crosses IPC — backends-panel.js renders whatever is here and
  // names no backend. `description` is descriptor-authored markup (the <code> tag is ours, not user
  // input) and is interpolated raw on purpose.
  //
  // Each field is a plain GLOBAL setting keyed by `id`, not a backendDefaults option — settings-panel.js
  // owns the save path and finds the control by `domId`. That is a string shared across two files with
  // nothing but `test/backend-integrations.test.js` tying the ends together; do not rename one alone.
  integrations: {
    title: 'Integrations',
    fields: [
      {
        id: 'attentionHooks',
        domId: 'sv-attention-hooks',
        type: 'toggle',
        label: 'Claude Code hooks for attention',
        description: 'More reliable attention detection than the terminal check alone.',
        // Plain text: `integrationsHtml` writes `description` raw and `more` escaped, so no markup in either.
        more: 'Catches permission and tool prompts the terminal heuristic can miss. Adds a reversible hook to ~/.claude/settings.json; turning this off removes it again.',
      },
      {
        // #938. Global and not a launch option: it shapes the one store every session of this instance shares.
        id: globalInstructions.SETTING,
        domId: 'sv-isolated-global-instructions',
        type: 'select',
        isolatedOnly: true,
        choices: globalInstructions.LEVELS,
        choiceLabels: {
          off: 'Off: only this instance\'s own',
          read: 'Read: Claude sees them, its edits are refused',
          shared: 'Shared: Claude can change your real files',
        },
        default: 'off',
        label: 'Your global Claude instructions',
        description: 'What sessions of this isolated instance see of your ~/.claude/CLAUDE.md and rules.',
        more: 'Applies from the next session start. Read refuses Claude\'s edit tools anywhere under ~/.claude, but not a shell command, and Restricted mode ignores the refusal. Shared links your real rules folder into this instance: a test here can then change the instructions every Claude session on this machine reads.',
      },
    ],
  },
};
