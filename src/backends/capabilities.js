// backends/capabilities.js — the catalog of "what can this backend actually do", and the normalizer
// that turns a descriptor's declaration into one answer per row (#439).
//
// WHY THE ANSWER IS DECLARED AND NOT DERIVED. The obvious implementation is
// `typeof descriptor.someHook === 'function'`, and it produces a matrix that is wrong. Nearly every
// hook exists on every backend: `plansDir`, `memorySources`, `resolveLineage`, `openedWithCommand`,
// `cliHomeEnv`,
// `transcriptPathFor` and `listResources` are declared by all five, and several of them are declared
// precisely in order to DECLINE — agy's `cliHomeEnv` returns null, Codex' `resolveLineage` returns
// null, Hermes' `plansDir` returns null. Presence says a backend answered the question, not what it
// answered. Two backends enumerate their skill files and two stop at the directory, through the same
// hook name.
//
// So each backend states its own answer here, and the derivation survives only as a CHECK: a row that
// claims `yes` while its hook is absent fails `test/backend-capabilities.test.js`. Declaration can
// drift from reality; that test is what stops it drifting silently.
//
// The catalog is keyed by CAPABILITY, never by backend id — it is the same question asked of every
// backend, so it belongs in the core rather than in the renderer (which may hold no per-backend table
// at all) and not in any one backend's folder.
'use strict';

// The three answers a backend may give. `limited` REQUIRES a note: a half-yes that does not say what
// is missing is worse than a plain no, because the reader cannot tell which half they get.
const STATES = ['yes', 'limited', 'no'];

// Row groups, in display order.
const GROUPS = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'models', label: 'Models & launch' },
  { id: 'live', label: 'Live status' },
  { id: 'resources', label: 'Resources' },
  { id: 'terminal', label: 'Terminal' },
];

// The rows, in display order within their group.
//
// `label` and `description` are written for someone deciding which backend to use, so a row names what
// the app can DO, never the hook behind it. `declaredBy` is the descriptor field the consistency check
// reads; a row with none (resourceDepth) has no single field that could answer for it.
const CATALOG = [
  {
    id: 'fork',
    group: 'sessions',
    label: 'Fork a session',
    description: 'Start a new session that continues an existing one, from the sidebar.',
    declaredBy: 'supportsFork',
  },
  {
    id: 'deleteSessions',
    group: 'sessions',
    label: "Delete a project's sessions",
    description: 'Remove this backend\'s transcripts for a project when the project is removed.',
    declaredBy: 'deleteSessions',
  },
  {
    id: 'moveProject',
    group: 'sessions',
    label: "Move a project's sessions",
    description: 'Follow a project to a new path instead of leaving its sessions behind at the old one.',
    declaredBy: 'rewriteProjectPath',
  },
  {
    id: 'transcriptHandoff',
    group: 'sessions',
    label: 'Hand a transcript to another agent',
    description: 'Give a fresh session a readable copy of an older one.',
    declaredBy: 'transcriptAccess',
  },
  {
    id: 'lineage',
    group: 'sessions',
    label: 'Show where a session came from',
    description: 'Link a session to the one it was forked or continued from.',
    declaredBy: 'resolveLineage',
  },
  {
    // #620: what decides "handoff recommended". A backend that cannot say how full the window is shows no
    // session-health badge at all rather than one guessed from turn counts.
    id: 'contextFill',
    group: 'sessions',
    label: 'How full the context window is',
    description: 'Tell how much of the model\'s context window the last turn used, which is what recommends a handoff.',
    declaredBy: 'contextWindow',
  },
  {
    // #754: what a RESUME launches on. A backend that can read the model the session last ran on from its own
    // store answers `yes`; the others resume on the configured default, as before.
    id: 'resumeModel',
    group: 'sessions',
    label: 'Resume on the model it last ran on',
    description: 'Launch a resumed session on the model it last used, instead of the configured default.',
    declaredBy: 'resumeLaunchOptions',
  },
  {
    // #507: the conversation as neutral messages, for the session discovery tools. A backend that can read its
    // own transcript grammar answers `yes`; the others decline until their reader lands.
    id: 'turnDigest',
    group: 'sessions',
    label: 'Read a session\'s recent turns',
    description: 'Give a bounded view of the latest turns of a session, so another session can see what it was doing.',
    declaredBy: 'readTurnDigest',
  },
  {
    // Spec 46 (#826): the Flow tab. Answered by the `sessionFlow` / `readSessionFlow` hook pair; the native drivers
    // forward their owner's.
    id: 'sessionFlow',
    group: 'sessions',
    label: 'Show a session\'s flow',
    description: 'Draw the session as steps and lanes with measured context checkpoints, read from its own transcript.',
    declaredBy: 'sessionFlow',
  },
  {
    // Spec 47 (#870): the session's edits, commits and pushes, read from its own transcript by the parser; the native
    // drivers share their owner's parser.
    id: 'sessionChanges',
    group: 'sessions',
    label: 'Track what a session changed',
    description: 'Count the files a session edited and list its commits and pushes, read from its own transcript.',
    declaredBy: 'reportsChanges',
  },
  {
    // Spec 55 (#924): the CLI's own rewind, asked for over the pipe. The declaring field is the driver's protocol half.
    id: 'restoreFiles',
    group: 'sessions',
    label: 'Restore files to before a turn',
    description: 'Put the files a session edited back to how they were before one of its prompts, from the conversation view.',
    declaredBy: 'rpc',
  },
  {
    id: 'modelList',
    group: 'models',
    label: 'Pick a model from a list',
    description: 'Offer the backend\'s own model names in the configure dialog instead of a free-text box.',
    declaredBy: 'listModels',
  },
  {
    id: 'endpoint',
    group: 'models',
    label: 'Point it at another endpoint',
    description: 'Run the same CLI against a different API host through a template.',
    declaredBy: 'endpointEnv',
  },
  {
    id: 'projectTrust',
    group: 'models',
    label: "Manage the CLI's project trust",
    description: 'Answer the "do you trust this directory" gate from the project manager.',
    declaredBy: 'projectTrust',
  },
  {
    // Not `subagents`: that bare word in quotes is Claude's on-disk store layout, and
    // `test/backend-path-neutrality.test.js` refuses it outside Claude's own folder. The guard cannot
    // tell a layout literal from a capability id, and it is right not to try.
    id: 'subagentSessions',
    group: 'live',
    label: 'Subagents',
    description: 'Show the agents a session spawned as sessions of their own.',
    declaredBy: 'supportsSubagents',
  },
  {
    id: 'liveOwners',
    group: 'live',
    label: 'Warn before resuming a busy session',
    description: 'Ask the CLI whether another process already holds this session.',
    declaredBy: 'liveOwnersCached',
  },
  {
    id: 'stopLiveOwner',
    group: 'live',
    label: 'Stop the process holding a session',
    description: 'Offer to end the process that is keeping a session from being resumed.',
    declaredBy: 'liveOwnerStopTarget',
  },
  {
    id: 'liveRebinding',
    group: 'live',
    label: 'Follow a session that renames itself',
    description: 'Keep a running terminal attached when the CLI moves it to a new session id.',
    declaredBy: 'supportsLiveRebinding',
  },
  {
    id: 'idleMaintenance',
    group: 'live',
    label: 'Maintenance while idle',
    description: 'Whether Switchboard can keep this CLI\'s prompt cache warm or compact its context while a session sits idle. Both are real model turns (spec 45).',
    declaredBy: 'idleMaintenance',
  },
  {
    id: 'queuedTurn',
    group: 'live',
    label: 'Notice a turn it has not announced',
    description: 'Tell whether the CLI still owes a turn, so a finished one is not reported as idle.',
    declaredBy: 'readTurnQueue',
  },
  {
    id: 'quota',
    group: 'live',
    label: 'Quota in the status bar',
    description: 'Report how much of the plan allowance is left.',
    declaredBy: 'usage',
  },
  {
    // Spec 48 V11 (#883): the usage answer's window buckets carry `resetsAt` and `windowMinutes`, so a burn rate can be projected.
    id: 'usageWindows',
    group: 'live',
    label: 'Usage windows with a reset time',
    description: 'Report each plan window with its length and reset time, so the Stats page can project the burn rate to the reset.',
    declaredBy: 'reportsUsageWindows',
  },
  {
    id: 'resourceDiscovery',
    group: 'resources',
    label: 'Find its settings, skills and rules',
    description: 'List the files and directories this CLI reads its own configuration from.',
    declaredBy: 'listResources',
  },
  {
    // Spec 57 (#964): the measuring half of the project check.
    id: 'contextFiles',
    group: 'resources',
    label: 'Measure what loads into the context',
    description: 'Say which instruction files, rules, skills and agents reach a session, when, and which are over a size limit.',
    declaredBy: 'contextFiles',
  },
  {
    id: 'resourceDepth',
    group: 'resources',
    label: 'List what is inside those directories',
    description: 'Name the individual skills, rules and hooks, not only the directory holding them.',
    declaredBy: 'expandResource',
  },
  {
    id: 'resourceWrite',
    group: 'resources',
    label: 'Edit those files in the app',
    description: 'Whether a skill, rule or settings file this backend lists can be saved from Switchboard, or only read.',
    declaredBy: 'resourceEditing',
  },
  {
    id: 'skillInvoke',
    group: 'resources',
    label: 'Run one of its skills from the prompt',
    description: 'Whether the skill picker can hand a skill over as this CLI\'s own command, or has to insert it as a reference the CLI then reads.',
    declaredBy: 'skillInvocation',
  },
  {
    id: 'resourcesFrom',
    group: 'resources',
    label: "Use another CLI's skills, commands, agents and MCP servers",
    description: 'Can be pointed at another backend, so the skills, commands, agents and MCP servers you keep for that CLI are offered in this one too (#632, #639, #633).',
    declaredBy: 'acceptsSharedResources',
  },
  {
    id: 'mcpInject',
    group: 'resources',
    label: "Give a session the app's MCP server",
    description: 'Whether Switchboard can hand its own MCP server to a session it starts, so the agent can use the app\'s tools (spec 34).',
    declaredBy: 'providesMcpInjection',
  },
  {
    id: 'mcpPrune',
    group: 'resources',
    label: 'Show a session only the servers the app gives it',
    description: 'Whether a project can ask that a session of this CLI sees only the MCP servers Switchboard hands it, leaving out the ones the CLI would otherwise load itself (spec 36).',
    declaredBy: 'providesMcpPrune',
  },
  {
    id: 'mcpReload',
    group: 'resources',
    label: 'Add or drop MCP servers in a running session',
    description: 'Whether a session that is already running can take a changed server list without a restart: from the server dialog, and when the project servers change in the settings (spec 50).',
    declaredBy: 'mcpReload',
  },
  {
    id: 'review',
    group: 'resources',
    label: 'Run a review for another session',
    description: 'Whether a session in another CLI can ask this one for a read-only second opinion: one turn, started by Switchboard, every ask refused (spec 39).',
    declaredBy: 'reviewProfile',
  },
  {
    id: 'task',
    group: 'resources',
    label: 'Run a task for another session',
    description: 'Whether a session in another CLI can hand this one a task that may write: started by Switchboard in a worktree of its own, each ask shown on the task\'s row (spec 41).',
    declaredBy: 'taskProfile',
  },
  {
    id: 'plans',
    group: 'resources',
    label: 'Plan documents',
    description: 'Show the plans this CLI writes in the Plans tab.',
    declaredBy: 'plansDir',
  },
  {
    id: 'planDirSetting',
    group: 'resources',
    label: 'Plans directory per project',
    description: 'Can be pointed at a project\'s own plans directory, so a plan written in one CLI can be read by another.',
    declaredBy: 'planDirSetup',
  },
  {
    id: 'projectConfig',
    group: 'resources',
    label: 'Per-project config outside the project',
    description: 'Read and edit what the CLI records about a project in its own home.',
    declaredBy: 'projectMeta',
  },
  {
    id: 'viewportPaging',
    group: 'terminal',
    label: "PageUp/PageDown scrolls Switchboard's scrollback",
    description: 'Whether the bare page keys scroll the terminal here or reach the CLI\'s own TUI.',
    declaredBy: 'pageKeyTarget',
  },
];

const CATALOG_IDS = CATALOG.map(c => c.id);

// A declaration is either a bare state (`'yes'`) or a state with a note (`{ state, note }`). Anything
// else is a defect and comes back as `unknown` rather than being guessed at — the test fails on it, and
// the matrix shows it as unanswered instead of quietly reading like a no.
function normalizeAnswer(raw) {
  if (typeof raw === 'string') {
    return STATES.includes(raw) ? { state: raw, note: null } : { state: 'unknown', note: null };
  }
  if (raw && typeof raw === 'object' && STATES.includes(raw.state)) {
    const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim() : null;
    return { state: raw.state, note };
  }
  return { state: 'unknown', note: null };
}

// One answer per catalog row, for one descriptor. A backend that says nothing about a row gets
// `unknown` — an explicit gap, because a silent `no` would let a forgotten row look like a decision.
function answersFor(descriptor) {
  const declared = (descriptor && descriptor.capabilities) || {};
  const out = {};
  for (const entry of CATALOG) {
    out[entry.id] = normalizeAnswer(declared[entry.id]);
  }
  return out;
}

// What crosses IPC once per `backends-list` payload, so the renderer holds no labels of its own.
function catalogForRenderer() {
  return {
    groups: GROUPS.map(g => ({ ...g })),
    rows: CATALOG.map(c => ({ id: c.id, group: c.group, label: c.label, description: c.description })),
  };
}

module.exports = { STATES, GROUPS, CATALOG, CATALOG_IDS, normalizeAnswer, answersFor, catalogForRenderer };
