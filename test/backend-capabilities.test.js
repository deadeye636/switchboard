'use strict';
// The capability matrix (#439). What a backend says it can do is DECLARED on its descriptor, and this
// file is the reason that declaration can be trusted: it refuses a gap, refuses a half-answer with no
// explanation, and refuses a `yes` whose hook is not there.
const test = require('node:test');
const assert = require('node:assert/strict');

const capabilities = require('../src/backends/capabilities');
const { CATALOG, CATALOG_IDS, STATES, answersFor, normalizeAnswer, catalogForRenderer } = capabilities;
const BACKENDS = require('../src/backends').list().filter(b => b.status === 'ready' && !b.isProfile);
const matrix = require('../src/renderer/panels/backend-capabilities');

// THE PINNED ANSWERS. One entry per backend and per capability, in the shape of `PAGE_KEY_TARGETS` in
// terminal-page-scroll.test.js and for the same reason: a change to any backend's answer has to fail
// HERE, by name, so whoever makes it says so out loud by editing this table.
//
// A loop asserting the same value across all backends would be the defect this guards against — it
// passes exactly when everything was moved together, which is the one case worth catching.
const PINNED = {
  claude: {
    fork: 'yes', deleteSessions: 'yes', moveProject: 'yes', transcriptHandoff: 'yes', lineage: 'yes',
    // limited (#620): the transcript never says [1m], so an opt-in 1M model with no spec reads as 200k.
    contextFill: 'limited',
    mcpInject: 'yes',     // --mcp-config file: external servers and the own discovery group, both called live (spec 36, spec 37 M1)
    mcpPrune: 'yes',  // spec 36: --strict-mcp-config via buildMcpPrune (plan 789 T4)
    mcpReload: 'no',  // spec 50 T1: every backend declines until its own step wires the hooks (claude-native T6, codex-native T8, pi-native T10)
    review: 'no',     // spec 39: a review runs on a pipe; Claude's pipe driver is claude-native
    task: 'no',     // spec 41: a task runs on a pipe; Claude's pipe driver is claude-native
    idleMaintenance: 'no', // spec 45 E2: the pipe driver is claude-native
    sessionFlow: 'limited', // spec 46: main and subagent lanes, risk marks; a background agent's end and approvals not read
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'yes', // spec 47: read from the transcript by the parser
    usageWindows: 'yes', // spec 48 V11: window length and reset time reported
    turnDigest: 'yes',   // #507: a bounded tail read of its JSONL
    resumeModel: 'yes', modelList: 'yes', endpoint: 'yes', projectTrust: 'yes',
    subagentSessions: 'yes', liveOwners: 'yes', stopLiveOwner: 'yes', liveRebinding: 'yes',
    queuedTurn: 'yes', quota: 'yes',
    resourceDiscovery: 'yes', contextFiles: 'limited', resourceDepth: 'yes', resourceWrite: 'yes', skillInvoke: 'yes', resourcesFrom: 'no', plans: 'yes', planDirSetting: 'yes', projectConfig: 'yes',
    viewportPaging: 'limited',
  },
  codex: {
    fork: 'limited', deleteSessions: 'yes', moveProject: 'yes', transcriptHandoff: 'yes', lineage: 'limited',
    contextFill: 'yes',   // it reports the window itself with every token_count (#620)
    mcpInject: 'yes',     // -c overrides + env token; a real Codex surfaces and calls the tools (spec 34)
    mcpPrune: 'no',   // spec 36, scope B: only the Claude family prunes; this one declines
    mcpReload: 'no',  // spec 50 T1: every backend declines until its own step wires the hooks (claude-native T6, codex-native T8, pi-native T10)
    review: 'no',     // spec 39: no pipe driver
    task: 'no',     // spec 41: no pipe driver
    idleMaintenance: 'no', // spec 45 E2: no pipe driver
    sessionFlow: 'limited', // spec 46: main plus child lanes, risk marks; approvals only as the guardian's verdict
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'limited', // spec 47: edits from apply-patch text only; commits and pushes only from one-command scripts
    usageWindows: 'limited', // spec 48 V11: window length and reset time, as fresh as the last turn
    turnDigest: 'yes',   // #507: a bounded tail read of its rollout
    resumeModel: 'yes', modelList: 'yes', endpoint: 'no', projectTrust: 'yes',
    subagentSessions: 'no', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'no',
    queuedTurn: 'no', quota: 'limited',
    resourceDiscovery: 'yes', contextFiles: 'limited', resourceDepth: 'yes', resourceWrite: 'yes', skillInvoke: 'no', resourcesFrom: 'no', plans: 'no', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'yes',
  },
  hermes: {
    fork: 'no', deleteSessions: 'no', moveProject: 'no', transcriptHandoff: 'yes', lineage: 'yes',
    contextFill: 'no',    // token totals per session only, no last turn (#620)
    mcpInject: 'no',
    mcpPrune: 'no',   // spec 36, scope B: only the Claude family prunes; this one declines
    mcpReload: 'no',  // spec 50 T1: every backend declines until its own step wires the hooks (claude-native T6, codex-native T8, pi-native T10)
    review: 'no',     // spec 39: no pipe driver
    task: 'no',     // spec 41: no pipe driver
    idleMaintenance: 'no', // spec 45 E2: no pipe driver
    sessionFlow: 'no', // spec 46: declined: SQLite rows, nothing measured
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'no', // spec 47: declined for now
    usageWindows: 'no', // spec 48 V11: declined, see its descriptor
    turnDigest: 'yes',   // #507: the viewer's SQL reader, bounded by a row limit
    resumeModel: 'no', modelList: 'no', endpoint: 'no', projectTrust: 'no',
    // `subagentSessions: 'no'` here is a DECIDED no, not a missing implementation (#553), and it is the
    // one answer in this table that would read as an oversight without a line saying otherwise. Hermes
    // does write a session row per delegated child, in the same database this backend reads. They are not
    // surfaced because a child belongs to its parent's turn — Hermes hides them in its own search for the
    // same reason — and because the seam's fourth part, the drive, exists only for Claude's store
    // (`detectSubagentTransitions` walks `PROJECTS_DIR`, and decides completion by 30 s of unchanged
    // mtime, which a database row does not have). If Hermes is ever in real use here, reopen #553: the
    // listing alone is the cheap half, and it is declared `limited` with a note, never a bare `yes`.
    subagentSessions: 'no', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'no',
    queuedTurn: 'no', quota: 'no',
    resourceDiscovery: 'limited', contextFiles: 'no', resourceDepth: 'yes', resourceWrite: 'yes', skillInvoke: 'yes', resourcesFrom: 'no', plans: 'no', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'yes',
  },
  pi: {
    fork: 'limited', deleteSessions: 'yes', moveProject: 'yes', transcriptHandoff: 'yes', lineage: 'limited',
    contextFill: 'limited',   // only for a model its own catalog lists with a window (#620)
    mcpInject: 'limited', // #808: http servers through Pi's own client (Pi 1.1+); stdio stays with the resources extension
    mcpPrune: 'no',   // spec 36, scope B: only the Claude family prunes; this one declines
    mcpReload: 'no',  // spec 50 T1: every backend declines until its own step wires the hooks (claude-native T6, codex-native T8, pi-native T10)
    review: 'no',     // spec 39: a review runs on a pipe; Pi's pipe driver is pi-native
    task: 'no',     // spec 41: a task runs on a pipe; Pi's pipe driver is pi-native
    idleMaintenance: 'no', // spec 45 E2: the pipe driver is pi-native
    sessionFlow: 'limited', // spec 46: one lane, agents as a summary step, no approval step in a terminal
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'limited', // spec 47: a delegated agent (the subagent tool) runs without a session file, so its changes are not seen
    usageWindows: 'no', // spec 48 V11: declined, see its descriptor
    turnDigest: 'yes',   // #507: a bounded tail read of its session file
    resumeModel: 'yes', modelList: 'yes', endpoint: 'no', projectTrust: 'yes',
    subagentSessions: 'no', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'yes',
    // limited, not yes (#530): its extension reports THAT a prompt waits, never how many, and a session
    // whose extension never reported has no answer at all rather than an empty one.
    queuedTurn: 'limited', quota: 'no',
    resourceDiscovery: 'yes', contextFiles: 'no', resourceDepth: 'yes', resourceWrite: 'limited', skillInvoke: 'yes', resourcesFrom: 'yes', plans: 'no', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'yes',
  },
  // Pi driven over its RPC mode (#568). Every answer that is about the BINARY or its store is Pi's; the three
  // that differ are about how it is driven — no terminal to page, no binding extension to re-key through, and
  // a queue it hears about on its own pipe while the turn-hold still reads the terminal backend's record.
  'pi-native': {
    fork: 'limited', deleteSessions: 'yes', moveProject: 'yes', transcriptHandoff: 'yes', lineage: 'limited',
    contextFill: 'limited',
    mcpInject: 'limited', // #808: Pi's quartet; each call reaches the approval gate
    mcpPrune: 'no',   // spec 36, scope B: only the Claude family prunes; this one declines
    mcpReload: 'limited', // spec 50 T10: a reload ends and restarts every server, idle only; a header row and a first stdio server need a restart
    review: 'yes',    // spec 39: reviewProfile with the approval gate on
    task: 'yes',    // spec 41: taskProfile, asks shown on the row
    idleMaintenance: 'limited', // spec 45: the hit verdict is best effort
    sessionFlow: 'limited', // spec 46: read through its owner Pi
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'limited', // spec 47: through its owner Pi (a delegated agent is not seen)
    usageWindows: 'no', // spec 48 V11: declined, see its descriptor
    turnDigest: 'yes',   // #507: Pi's answer, over the same store
    resumeModel: 'yes', modelList: 'yes', endpoint: 'no', projectTrust: 'yes',
    subagentSessions: 'no', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'no',
    queuedTurn: 'limited', quota: 'no',
    resourceDiscovery: 'yes', contextFiles: 'no', resourceDepth: 'yes', resourceWrite: 'limited', skillInvoke: 'yes', resourcesFrom: 'yes', plans: 'no', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'no',
  },
  // Claude driven over its stream-json pipe (#660). The binary's and the store's answers are Claude's; the
  // ones that differ are either about how it is driven (no terminal, no binding, no queue count on the stream)
  // or answered ONCE by the terminal backend, because a second answer over the same file would be drawn twice
  // (the endpoint, the account's quota, the project config, the live owners, the subagent rows).
  'claude-native': {
    fork: 'yes', deleteSessions: 'yes', moveProject: 'yes', transcriptHandoff: 'yes', lineage: 'yes',
    contextFill: 'limited',
    mcpInject: 'yes',     // the same --mcp-config file on the pipe; a call arrives as an approval card (spec 37 M3)
    mcpPrune: 'yes',  // spec 36: same --strict-mcp-config hook as terminal Claude (plan 789 T4)
    mcpReload: 'limited', // spec 50 T6: mcp_set_servers adds and drops what the app gave since the launch; a launch-given server needs a restart
    review: 'yes',    // spec 39: reviewProfile in plan mode
    task: 'yes',    // spec 41: taskProfile, asks shown on the row
    idleMaintenance: 'limited', // spec 45: the hit verdict is best effort
    sessionFlow: 'limited', // spec 46: read through its owner Claude
    restoreFiles: 'limited', // spec 55: through Claude's checkpoints; shell and subagent edits stay
    sessionChanges: 'yes', // spec 47: read from the transcript by the parser
    usageWindows: 'no', // spec 48 V11: declined, see its descriptor
    turnDigest: 'yes',   // #507: Claude's reader, over the same store
    resumeModel: 'yes', modelList: 'yes', endpoint: 'no', projectTrust: 'yes',
    subagentSessions: 'no', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'no',
    queuedTurn: 'no', quota: 'no',
    resourceDiscovery: 'yes', contextFiles: 'limited', resourceDepth: 'yes', resourceWrite: 'yes', skillInvoke: 'yes', resourcesFrom: 'no', plans: 'yes', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'no',
  },
  // Codex driven over app-server (#734). The binary's and the store's answers are Codex'; what differs is the terminal, what
  // the terminal backend answers once for both (the account), and what has not been measured over app-server yet.
  'codex-native': {
    fork: 'limited', deleteSessions: 'yes', moveProject: 'yes', transcriptHandoff: 'yes', lineage: 'limited',
    contextFill: 'yes',
    mcpInject: 'limited', // spec 49 (#911): -c rows fixed for the process; under policy never a call fails
    mcpPrune: 'no',   // spec 36, scope B: only the Claude family prunes; this one declines
    mcpReload: 'limited', // spec 50 T8: a manual reload re-reads config.toml; the app-given -c servers are fixed per process (restart notice)
    review: 'yes',    // spec 39: reviewProfile in Codex' read-only sandbox (#939)
    task: 'yes',    // spec 41: taskProfile, asks before every command and patch (#939)
    idleMaintenance: 'limited', // spec 45: one sample per gap
    sessionFlow: 'limited', // spec 46: read through its owner Codex
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'limited', // spec 47: through its owner Codex
    usageWindows: 'no', // spec 48 V11: declined, see its descriptor
    turnDigest: 'yes',
    resumeModel: 'yes', modelList: 'yes', endpoint: 'no', projectTrust: 'yes',
    subagentSessions: 'no', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'no',
    queuedTurn: 'no', quota: 'no',
    resourceDiscovery: 'yes', contextFiles: 'limited', resourceDepth: 'yes', resourceWrite: 'yes', skillInvoke: 'yes', resourcesFrom: 'no', plans: 'no', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'no',
  },
  agy: {
    fork: 'no', deleteSessions: 'yes', moveProject: 'no', transcriptHandoff: 'yes', lineage: 'no',
    contextFill: 'no',    // protobuf generation metadata, no readable token counts (#620)
    mcpInject: 'limited', // plugin-bundle channel written; tool surfacing to the model unproven (spec 34)
    mcpPrune: 'no',   // spec 36, scope B: only the Claude family prunes; this one declines
    mcpReload: 'no',  // spec 50 T1: every backend declines until its own step wires the hooks (claude-native T6, codex-native T8, pi-native T10)
    review: 'no',     // spec 39: no pipe driver
    task: 'no',     // spec 41: no pipe driver
    idleMaintenance: 'no', // spec 45 E2: no pipe driver
    sessionFlow: 'no', // spec 46: declined: protobuf, no token counts
    restoreFiles: 'no', // spec 55: see its descriptor
    sessionChanges: 'no', // spec 47: declined for now
    usageWindows: 'no', // spec 48 V11: declined, see its descriptor
    turnDigest: 'limited', // #507: whole-database walk, so it declines above a size guard
    resumeModel: 'no', modelList: 'yes', endpoint: 'no', projectTrust: 'no',
    // limited (#739): subagent conversations nest under their root and read through the export, but no
    // watcher drives agy's store, so there is no live spawn/finish status for them.
    subagentSessions: 'limited', liveOwners: 'no', stopLiveOwner: 'no', liveRebinding: 'no',
    queuedTurn: 'no', quota: 'yes',
    resourceDiscovery: 'yes', contextFiles: 'no', resourceDepth: 'yes', resourceWrite: 'yes', skillInvoke: 'no', resourcesFrom: 'no', plans: 'no', planDirSetting: 'no', projectConfig: 'no',
    viewportPaging: 'yes',
  },
};

// Is the descriptor field behind a row actually there? `false` and `null` count as absent on purpose —
// `supportsFork: false` and `plansDir: () => null` are how a backend DECLINES, and a row claiming `yes`
// over a decline is exactly the drift this check exists for.
function fieldPresent(descriptor, field) {
  const value = descriptor[field];
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

test('the catalog is well formed', () => {
  const groupIds = new Set(capabilities.GROUPS.map(g => g.id));
  const seen = new Set();
  for (const row of CATALOG) {
    assert.ok(row.id && !seen.has(row.id), `duplicate or missing capability id: ${row.id}`);
    seen.add(row.id);
    assert.ok(row.label && row.description, `${row.id}: a row needs a label and a description`);
    assert.ok(groupIds.has(row.group), `${row.id}: unknown group "${row.group}"`);
  }
});

test('every ready backend answers every capability', () => {
  for (const backend of BACKENDS) {
    const answers = answersFor(backend);
    for (const id of CATALOG_IDS) {
      assert.ok(STATES.includes(answers[id].state),
        `${backend.id} does not answer "${id}" — every backend answers every row, declining included`);
    }
  }
});

test('a limited answer says what is limited', () => {
  for (const backend of BACKENDS) {
    const answers = answersFor(backend);
    for (const id of CATALOG_IDS) {
      if (answers[id].state !== 'limited') continue;
      assert.ok(answers[id].note,
        `${backend.id}.${id} is "limited" with no note — a half-yes that does not say which half is worse than a no`);
    }
  }
});

test('a "yes" is backed by the hook it claims', () => {
  for (const backend of BACKENDS) {
    const answers = answersFor(backend);
    for (const row of CATALOG) {
      if (!row.declaredBy || answers[row.id].state !== 'yes') continue;
      assert.ok(fieldPresent(backend, row.declaredBy),
        `${backend.id}.${row.id} says "yes" but declares no ${row.declaredBy} — the declaration has drifted from the descriptor`);
    }
  }
});

test('the page-key row agrees with the descriptor it describes', () => {
  // The one row whose descriptor field is a value rather than a presence, so the generic check above
  // cannot see a mismatch: 'viewport' means the app pages, 'pty' means the CLI's TUI does.
  //
  // `limited` is the third honest answer and it needs its note (#558): a CLI that is not always on the
  // buffer that HAS a scrollback pages only half the time, and a bare yes would assert what the
  // descriptor's own comment says it cannot predict. What is refused either way is a 'pty' backend
  // claiming it pages, and a 'viewport' one answering no.
  for (const backend of BACKENDS) {
    const answer = answersFor(backend).viewportPaging;
    const claimsPaging = answer.state === 'yes' || answer.state === 'limited';
    assert.equal(claimsPaging, backend.pageKeyTarget === 'viewport',
      `${backend.id}: viewportPaging says "${answer.state}" but pageKeyTarget is "${backend.pageKeyTarget}"`);
    if (answer.state === 'limited') {
      assert.ok(answer.note, `${backend.id}: a limited answer has to say which half is missing`);
    }
  }
});

test('the answers are the pinned ones', () => {
  assert.deepEqual(BACKENDS.map(b => b.id).sort(), Object.keys(PINNED).sort(),
    'a backend was added or removed — pin its answers in PINNED above');
  for (const backend of BACKENDS) {
    const answers = answersFor(backend);
    for (const id of CATALOG_IDS) {
      assert.equal(answers[id].state, PINNED[backend.id][id],
        `${backend.id}.${id} changed to "${answers[id].state}" — pinned as "${PINNED[backend.id][id]}"`);
    }
  }
});

test('a template inherits its base backend\'s answers', () => {
  // A template runs the base's binary, so it can do what the base can. Without the forward in
  // profileToDescriptor every template would answer "unknown" to every row.
  const { profileToDescriptor } = require('../src/backends');
  if (typeof profileToDescriptor !== 'function') return;   // not exported: nothing to assert here
  const template = profileToDescriptor({ id: 't1', name: 'T', backendId: 'claude' });
  assert.deepEqual(answersFor(template), answersFor(BACKENDS.find(b => b.id === 'claude')));
});

test('a malformed declaration reads as unknown, not as a no', () => {
  assert.deepEqual(normalizeAnswer('maybe'), { state: 'unknown', note: null });
  assert.deepEqual(normalizeAnswer(undefined), { state: 'unknown', note: null });
  assert.deepEqual(normalizeAnswer({ state: 'limited' }), { state: 'limited', note: null });
  assert.deepEqual(normalizeAnswer({ state: 'limited', note: '  x  ' }), { state: 'limited', note: 'x' });
  assert.deepEqual(normalizeAnswer('yes'), { state: 'yes', note: null });
});

// --- what the renderer does with it -------------------------------------------------------------

test('templates get no column, built-ins do — switched off or not', () => {
  const columns = matrix.capabilityColumns([
    { id: 'a', label: 'A', status: 'ready', enabled: true, capabilities: {} },
    { id: 'b', label: 'B', status: 'ready', enabled: false, capabilities: {} },
    { id: 'c', label: 'C', status: 'planned', enabled: true, capabilities: {} },
    { id: 't', label: 'T', status: 'ready', enabled: true, isProfile: true, capabilities: {} },
  ]);
  assert.deepEqual(columns.map(c => c.id), ['a', 'b']);
  assert.equal(columns[1].disabled, true);
});

test('the matrix renders every catalog row and every backend', () => {
  const catalog = catalogForRenderer();
  const columns = matrix.capabilityColumns(BACKENDS.map(b => ({ ...b, capabilities: answersFor(b) })));
  const html = matrix.capabilityMatrixHtml(catalog, columns);
  const esc = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  for (const row of catalog.rows) assert.ok(html.includes(esc(row.label)), `matrix omits the row "${row.id}"`);
  for (const column of columns) assert.ok(html.includes(column.label), `matrix omits the backend "${column.id}"`);
});

test('a note reaches the cell, escaped', () => {
  const catalog = { groups: [{ id: 'g', label: 'G' }], rows: [{ id: 'r', group: 'g', label: 'R', description: 'D' }] };
  const html = matrix.capabilityMatrixHtml(catalog, [
    { id: 'x', label: 'X', answers: { r: { state: 'limited', note: 'only <after> the first turn' } } },
  ]);
  assert.ok(html.includes('only &lt;after&gt; the first turn'), 'the note is rendered');
  assert.ok(!html.includes('<after>'), 'the note is escaped');
});

test('an unanswered row is drawn as a gap, not as a no', () => {
  const catalog = { groups: [{ id: 'g', label: 'G' }], rows: [{ id: 'r', group: 'g', label: 'R', description: 'D' }] };
  const html = matrix.capabilityMatrixHtml(catalog, [{ id: 'x', label: 'X', answers: {} }]);
  assert.ok(html.includes('cap-unknown'), 'an unanswered row is visibly unanswered');
});
