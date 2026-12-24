// Parity across backends.
//
// The final full-system review found the same defect repeatedly: a bug was found in ONE backend, fixed
// there, and its siblings were never re-checked (fork, the busy-state tail window, the transcript
// viewer, the availability probe — each fixed for exactly one backend). These tests assert the
// PROPERTIES every backend must share, so the next backend cannot quietly skip one.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { stripComments } = require('./helpers/strip-comments');

const backends = require('../src/backends');
const codexState = require('../src/backends/codex/state');

// Registry-driven, not a hand-maintained roster (#195): a newly registered `ready` backend is covered
// the moment it is seeded, and one that cannot satisfy a contract fails the suite on registration —
// which is the point. A literal id list reproduced, one level up, the very "a sibling quietly keeps the
// defect" failure these tests exist to kill. `status === 'ready'` drops the `planned` dummies (agy);
// profiles run a base backend's binary and are not their own store.
const READY = backends.list().filter(b => b.status === 'ready' && !b.isProfile);
// File-mode backends (own transcript files) owe the incremental-parse contract; a db-backed one (Hermes,
// `transcriptAccess: 'export'`) does not, it only versions its parser.
//
// A backend that DRIVES another backend's transcripts (`transcriptsOf`, #568) reads them through that owner,
// so the owner carries the contract; the drive-only backend has no parser of its own on purpose (see the
// test below, which is what stops it from growing one).
const FILE_MODE = READY.filter(b => b.transcriptAccess === 'file' && !b.transcriptsOf);

test('model-discovery fields are backed by a backend-owned listModels hook', () => {
  for (const b of READY) {
    const fields = Array.isArray(b.configFields) ? b.configFields : [];
    const wants = fields.filter(f => f.modelDiscovery === true);
    if (!wants.length) {
      assert.equal(b.listModels, undefined, `${b.id}: no model-discovery field, no listModels hook`);
      continue;
    }
    assert.equal(typeof b.listModels, 'function', `${b.id}: model-discovery fields need listModels()`);
  }
});

// #925: a field that asks for notes on its value is answered by the backend's own `optionNotes` hook, and a
// backend with no such field declares no hook nobody asks.
test('notesOnValue fields are backed by a backend-owned optionNotes hook', () => {
  for (const b of READY) {
    const fields = Array.isArray(b.configFields) ? b.configFields : [];
    if (!fields.some(f => f.notesOnValue === true)) {
      assert.equal(b.optionNotes, undefined, `${b.id}: no notesOnValue field, no optionNotes hook`);
      continue;
    }
    assert.equal(typeof b.optionNotes, 'function', `${b.id}: notesOnValue fields need optionNotes()`);
    for (const f of fields.filter(x => x.notesOnValue === true)) {
      assert.ok(Array.isArray(b.optionNotes(f.id, '')), `${b.id}.${f.id}: an empty value answers an array`);
    }
  }
});

test('backend resource discovery is descriptor-owned and optional', () => {
  for (const b of READY) {
    if (b.listResources === undefined) continue;
    assert.equal(typeof b.listResources, 'function', `${b.id}: listResources must be a hook`);
    const res = b.listResources({ projectPath: null });
    assert.ok(res && typeof res === 'object', `${b.id}.listResources returns an object`);
    assert.equal(typeof res.ok, 'boolean', `${b.id}.listResources returns {ok}`);
    if (res.ok) assert.ok(Array.isArray(res.resources), `${b.id}.listResources returns {resources: []}`);
  }
});

test('every ready backend declares an availability probe', () => {
  // Without one, an enabled-but-not-installed backend is offered in the picker and dies in the terminal
  // with a raw shell error instead of a sentence the user can act on (D15). Codex shipped without it.
  for (const b of READY) {
    const id = b.id;
    if (id === 'claude') continue;   // the default backend: if it is missing, the app has bigger problems
    assert.equal(typeof b.probe, 'function', `${id} must declare probe()`);
    const res = b.probe();
    assert.equal(typeof res.ok, 'boolean', `${id}.probe() returns {ok}`);
    if (!res.ok) assert.ok(res.reason && res.reason.length > 10, `${id}: an actionable reason, not a shrug`);
  }
});

test('every backend states whether it can fork — and only a forker gets forkFrom honoured', () => {
  // The Fork button used to be offered for every session. A backend that ignores `forkFrom` does not
  // "do nothing" — it launches an unrelated EMPTY session. So the capability must be explicit.
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.supportsFork, 'boolean', `${id} must state supportsFork`);

    const launch = b.buildLaunch({ cwd: '/p', sessionId: 's1', forkFrom: 'PARENT' });
    // A backend that opens its conversation over the pipe says it there: `init` is what its protocol gets (#734).
    const said = JSON.stringify([launch.args, launch.init]);
    if (b.supportsFork) {
      assert.match(said, /PARENT/, `${id} claims it can fork, so the parent id must reach the argv or the protocol`);
    } else {
      assert.ok(!said.includes('PARENT'), `${id} cannot fork — it must not pretend to`);
    }
  }
});

// #230: subagents are a Claude concept the core used to assume. Every backend now DECLARES whether it has
// them (supportsSubagents), the same way it declares supportsFork, so a feature or setting built on top has
// an honest per-backend answer instead of hard-wiring Claude. Claude does, and agy since #739 (each subagent
// writes a conversation of its own, linked to its root); the rest decline.
test('every backend declares supportsSubagents — and only Claude and agy have them today', () => {
  for (const b of READY) {
    assert.equal(typeof b.supportsSubagents, 'boolean', `${b.id} must state supportsSubagents`);
  }
  const HAVE = new Set(['claude', 'agy']);
  const claude = READY.find(b => b.id === 'claude');
  assert.equal(claude && claude.supportsSubagents, true, 'Claude spawns Task subagents — it must declare so');
  const agy = READY.find(b => b.id === 'agy');
  assert.equal(agy && agy.supportsSubagents, true, 'agy writes a conversation per subagent — it must declare so (#739)');
  for (const b of READY) {
    if (HAVE.has(b.id)) continue;
    assert.equal(b.supportsSubagents, false, `${b.id} has no subagent concept — it must not claim one`);
  }
});

// #632: whether a backend OFFERS its resources to another ("Resources from") is declared the same way —
// an object naming its listing sources, or an explicit null. A missing key would make "declines" and
// "forgot" the same answer, and a named source that the listing never emits is checked in
// test/resource-sources.test.js.
test('every backend declares sharedResources — an object naming listing sources, or null to decline', () => {
  for (const b of READY) {
    const d = backends.get(b.id);
    assert.ok(Object.prototype.hasOwnProperty.call(d, 'sharedResources'), `${b.id} must state sharedResources`);
    const shared = d.sharedResources;
    if (shared === null) continue;
    assert.ok(Array.isArray(shared.sources) && shared.sources.length, `${b.id}: sharedResources.sources must name something`);
    assert.equal(typeof d.listResources, 'function', `${b.id} offers resources it has no listing for`);
  }
});

// #235: declaring supportsSubagents (#230) was only half the seam. A backend that HAS subagents must also
// say how they are found, named and described, because the core stopped walking Claude's
// `<folder>/<parent>/subagents/` and stopped minting `sub:<parent>:<agent>` itself. The rule is symmetric,
// and the second half is the one that matters: a backend WITHOUT subagents must not carry the hooks, or
// "declines" and "forgot to implement" become the same thing to every caller.
test('a backend with subagents implements the whole seam — and one without carries none of it', () => {
  const SEAM = ['listSubagents', 'subagentMeta', 'subagentSessionId'];
  for (const b of READY) {
    if (b.supportsSubagents === true) {
      for (const hook of SEAM) {
        assert.equal(typeof b[hook], 'function', `${b.id} claims subagents — it must implement ${hook}`);
      }
    } else {
      for (const hook of SEAM) {
        assert.equal(b[hook], undefined, `${b.id} declines subagents — it must not implement ${hook}`);
      }
    }
  }
});

// The id space belongs to the backend that mints it (#235). Two properties the core relies on when it asks
// every subagent-capable backend for "its" id and takes the first that resolves: the id is deterministic,
// and it round-trips the two parts it was built from.
test('subagentSessionId is deterministic and distinct per (parent, agent)', () => {
  for (const b of READY) {
    if (b.supportsSubagents !== true) continue;
    const a = b.subagentSessionId('p1', 'a1');
    assert.equal(typeof a, 'string', `${b.id}: subagentSessionId must return a string`);
    assert.equal(b.subagentSessionId('p1', 'a1'), a, `${b.id}: same input must give the same id`);
    assert.notEqual(b.subagentSessionId('p1', 'a2'), a, `${b.id}: a different agent must give a different id`);
    assert.notEqual(b.subagentSessionId('p2', 'a1'), a, `${b.id}: a different parent must give a different id`);
  }
});

// listSubagents answers with null vs [] on purpose, and the core acts on the difference (bootstrap-quiet,
// #122). Pin it here so a backend cannot collapse the two and silently turn leftovers into spawn events.
test('listSubagents returns null when there is nothing to watch', () => {
  for (const b of READY) {
    if (b.supportsSubagents !== true) continue;
    const res = b.listSubagents('no-such-parent', { folderPath: path.join(os.tmpdir(), 'switchboard-absent-store') });
    assert.equal(res, null, `${b.id}: an absent store is "nothing to watch" (null), not "watched and empty" ([])`);
  }
});

// A capability the core reaches through a PAIR of hooks — one that allocates something per spawn, one that
// releases it again — is all-or-nothing. A backend that claims the capability and carries half of it leaves
// files nobody removes; one that carries a hook without claiming the capability cannot be told from a
// backend that has simply not got round to it, and the core has no way to ask.
//
// **This table is a SECOND COPY** of what the descriptors declare in `src/backends/*/index.js` (and of the
// passthrough in `src/backends/index.js`, which forwards these hooks to a profile). Nothing registers a
// hook pair, so a third one means a row here — and the test below derives the pairs back out of the
// descriptors so a missing row fails by name instead of being covered by nobody.
//
//   #223 — a backend that re-identifies a LIVE session mid-flight (Claude's /clear mints a new id while
//     the PTY keeps running; Codex's /new is the same shape) writes a binding file per spawn.
//   #569 — a backend that offers the app's document conventions as commands inside the session writes a
//     directory of prompt templates per spawn.
const HOOK_PAIRS = [
  { flag: 'supportsLiveRebinding', pair: ['buildLiveBinding', 'releaseLiveBinding'], what: 'live rebinding' },
  { flag: 'providesPromptTemplates', pair: ['buildPromptTemplates', 'releasePromptTemplates'], what: 'prompt templates' },
  { flag: 'providesRuntimeExtension', pair: ['buildRuntimeExtension', 'releaseRuntimeExtension'], what: 'a runtime extension (#568)' },
  { flag: 'providesSessionResources', pair: ['buildSessionResources', 'releaseSessionResources'], what: 'session resources — another CLI\'s skills and commands, and the subagent tool (#632, #634)' },
  { flag: 'providesMcpInjection', pair: ['buildMcpInjection', 'releaseMcpInjection'], what: 'per-spawn MCP injection (spec 34)' },
];

test('a backend that claims a paired capability implements the pair — one that cannot carries neither', () => {
  for (const { flag, pair, what } of HOOK_PAIRS) {
    for (const b of READY) {
      if (b[flag] === true) {
        for (const fn of pair) {
          assert.equal(typeof b[fn], 'function', `${b.id} claims ${what} (${flag}) — it must implement ${fn}`);
        }
      } else {
        for (const fn of pair) {
          assert.equal(b[fn], undefined, `${b.id} does not claim ${what} (${flag}) — it must not implement ${fn}`);
        }
      }
    }
  }
});

// The other direction (`.claude/rules/guards-and-scripts.md`: an entry carries its reason and the list is
// checked BOTH ways). A hook pair a backend grows without a row above would otherwise be guarded by nobody,
// and the table would read as coverage. Derived from the descriptors' own source with its prose dropped
// (CLAUDE.md reflex 14) — a pair named only in a comment is not a pair anything calls.
test('every build*/release* hook pair a descriptor declares has a row in HOOK_PAIRS', () => {
  const known = new Set(HOOK_PAIRS.map(p => p.pair[0]));
  const dir = path.join(__dirname, '..', 'src', 'backends');
  let seen = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    let src;
    try { src = stripComments(fs.readFileSync(path.join(dir, entry.name, 'index.js'), 'utf8')); } catch { continue; }
    for (const m of src.matchAll(/\bbuild([A-Z][A-Za-z0-9]*)\s*[:(]/g)) {
      const noun = m[1];
      if (!new RegExp(`\\brelease${noun}\\b`).test(src)) continue;
      seen++;
      assert.ok(known.has(`build${noun}`),
        `src/backends/${entry.name}/index.js declares build${noun}/release${noun}, which no HOOK_PAIRS row ` +
        'names — add the row with the capability flag that gates it, or the pair is guarded by nothing');
    }
  }
  // …and a derivation that finds nothing is not coverage. The pairs that exist today.
  assert.ok(seen >= HOOK_PAIRS.length, `expected each of the ${HOOK_PAIRS.length} known pairs to be found in a descriptor`);
});

// Spec 34, "The injection capability": the per-spawn MCP hook is a QUARTET — `providesMcpInjection` +
// `buildMcpInjection` / `releaseMcpInjection` + `acceptsMcpTransports` — and every backend answers it,
// declining included. A decline is `providesMcpInjection: false` and none of the other three. The pair is
// also a row of HOOK_PAIRS above (agy implements it); this test adds the `acceptsMcpTransports` half.
test('every backend answers the MCP injection quartet — a decline carries the flag and nothing else', () => {
  for (const b of READY) {
    assert.equal(typeof b.providesMcpInjection, 'boolean', `${b.id} must answer providesMcpInjection, declining with false`);
    if (b.providesMcpInjection === true) {
      assert.equal(typeof b.buildMcpInjection, 'function', `${b.id} claims MCP injection — it must implement buildMcpInjection`);
      assert.equal(typeof b.releaseMcpInjection, 'function', `${b.id} claims MCP injection — it must implement releaseMcpInjection`);
      assert.ok(Array.isArray(b.acceptsMcpTransports) && b.acceptsMcpTransports.length > 0
        && b.acceptsMcpTransports.every(t => t === 'http' || t === 'stdio'),
      `${b.id} claims MCP injection — it must declare acceptsMcpTransports as a non-empty list of 'http' / 'stdio'`);
    } else {
      for (const fn of ['buildMcpInjection', 'releaseMcpInjection', 'acceptsMcpTransports']) {
        assert.equal(b[fn], undefined, `${b.id} declines MCP injection — it must not declare ${fn}`);
      }
    }
  }
});

// Spec 36, "Prune": the per-spawn MCP prune is a FLAG + ONE HOOK, with no release half (a prune is launch arguments
// and environment, never a file), so it is not a row of HOOK_PAIRS. Every backend answers the flag, declining
// included; a declining backend carries no hook.
test('every backend answers the MCP prune flag — a decline carries the flag and no hook', () => {
  for (const b of READY) {
    assert.equal(typeof b.providesMcpPrune, 'boolean', `${b.id} must answer providesMcpPrune, declining with false`);
    if (b.providesMcpPrune === true) {
      assert.equal(typeof b.buildMcpPrune, 'function', `${b.id} claims MCP prune — it must implement buildMcpPrune`);
    } else {
      assert.equal(b.buildMcpPrune, undefined, `${b.id} declines MCP prune — it must not declare buildMcpPrune`);
    }
  }
});

// Spec 50: every backend answers `mcpReload()` — `null` to decline, else { manual, auto, when, removes } — and one that
// answers carries the two rpc hooks the core reads (`mcpReloadCommand`, `mcpReloadResult`) beside a pipe.
test('every backend answers the live MCP reload — null declines, an answer needs the pipe and both hooks', () => {
  for (const b of READY) {
    assert.equal(typeof b.mcpReload, 'function', `${b.id} must answer mcpReload, declining with () => null`);
    const answer = b.mcpReload();
    if (answer === null) continue;
    assert.ok(['apply', 'notice', 'none'].includes(answer.auto), `${b.id}: auto`);
    assert.ok(['any', 'idle'].includes(answer.when), `${b.id}: when`);
    assert.ok(['all', 'dynamic-only', 'none'].includes(answer.removes), `${b.id}: removes`);
    assert.equal(typeof answer.manual, 'boolean', `${b.id}: manual`);
    assert.ok(b.transport && b.rpc, `${b.id} answers a reload without a pipe`);
    assert.equal(typeof b.rpc.mcpReloadCommand, 'function', `${b.id} answers a reload without rpc.mcpReloadCommand`);
    assert.equal(typeof b.rpc.mcpReloadResult, 'function', `${b.id} answers a reload without rpc.mcpReloadResult`);
  }
});

// Spec 50 T6: which backends answer a live reload, and what they answer (the table to edit when a backend is wired).
const MCP_RELOAD_PINNED = {
  'claude-native': { manual: true, auto: 'apply', when: 'any', removes: 'dynamic-only' },
  'codex-native': { manual: true, auto: 'notice', when: 'any', removes: 'dynamic-only' },
  'pi-native': { manual: true, auto: 'apply', when: 'idle', removes: 'all' },
};
test('the backends that answer a live MCP reload are the pinned ones, with the pinned answer', () => {
  for (const b of READY) assert.deepEqual(b.mcpReload(), MCP_RELOAD_PINNED[b.id] || null, `${b.id}: mcpReload()`);
});

// Spec 39 (#507 slice 2b): every backend answers `reviewProfile` — `null` to decline, else `{ options }` — and a
// backend that answers a profile has the pipe and the answer reader a review needs.
function reviewHookProblem(b) {
  if (typeof b.reviewProfile !== 'function') return `${b.id} must answer reviewProfile, declining with () => null`;
  const profile = b.reviewProfile();
  if (profile === null) return null;
  if (!profile || typeof profile.options !== 'object' || !profile.options) return `${b.id}: reviewProfile must answer null or { options }`;
  if (!b.transport || !b.rpc || typeof b.rpc.assistantTextOf !== 'function') {
    return `${b.id} offers a review profile without a pipe and rpc.assistantTextOf`;
  }
  return null;
}

test('every backend answers the review profile hook — a decline is () => null', () => {
  for (const b of READY) assert.equal(reviewHookProblem(b), null);
  // The guard has teeth: a descriptor without the hook, or with a profile and no pipe, fails it.
  assert.match(reviewHookProblem({ id: 'stub' }), /must answer reviewProfile/);
  assert.match(reviewHookProblem({ id: 'stub', reviewProfile: () => ({ options: {} }) }), /without a pipe/);
  assert.match(reviewHookProblem({ id: 'stub', reviewProfile: () => 'yes' }), /null or \{ options \}/);
});

// Spec 41 (#804): every backend answers `taskProfile` the same way — `null` to decline, else `{ options }` — and a
// backend that answers one has the pipe and the answer reader a task needs.
function taskHookProblem(b) {
  if (typeof b.taskProfile !== 'function') return `${b.id} must answer taskProfile, declining with () => null`;
  const profile = b.taskProfile();
  if (profile === null) return null;
  if (!profile || typeof profile.options !== 'object' || !profile.options) return `${b.id}: taskProfile must answer null or { options }`;
  if (!b.transport || !b.rpc || typeof b.rpc.assistantTextOf !== 'function') {
    return `${b.id} offers a task profile without a pipe and rpc.assistantTextOf`;
  }
  return null;
}

test('every backend answers the task profile hook — a decline is () => null', () => {
  for (const b of READY) assert.equal(taskHookProblem(b), null);
  assert.match(taskHookProblem({ id: 'stub' }), /must answer taskProfile/);
  assert.match(taskHookProblem({ id: 'stub', taskProfile: () => ({ options: {} }) }), /without a pipe/);
  assert.match(taskHookProblem({ id: 'stub', taskProfile: () => 'yes' }), /null or \{ options \}/);
});

// Spec 45 (#827): every backend answers `idleMaintenance` — `null` to decline, else its cache class and refresh bound — and
// one that answers has the pipe a maintenance turn goes through.
function idleMaintenanceProblem(b) {
  if (typeof b.idleMaintenance !== 'function') return `${b.id} must answer idleMaintenance, declining with () => null`;
  const a = b.idleMaintenance();
  if (a === null) return null;
  if (!a || typeof a.cacheClass !== 'string' || !a.cacheClass || !(a.maxRefreshMs > 0) || typeof a.warm !== 'boolean' || typeof a.compact !== 'boolean') {
    return `${b.id}: idleMaintenance must answer null or { cacheClass, maxRefreshMs, warm, compact }`;
  }
  if (!b.transport || !b.rpc) return `${b.id} offers idle maintenance without a pipe`;
  return null;
}

test('every backend answers the idle maintenance hook — a decline is () => null', () => {
  for (const b of READY) assert.equal(idleMaintenanceProblem(b), null);
  assert.match(idleMaintenanceProblem({ id: 'stub' }), /must answer idleMaintenance/);
  assert.match(idleMaintenanceProblem({ id: 'stub', idleMaintenance: () => 'yes' }), /null or \{ cacheClass/);
  assert.match(idleMaintenanceProblem({ id: 'stub', idleMaintenance: () => ({ cacheClass: '5m', maxRefreshMs: 1, warm: true, compact: true }) }), /without a pipe/);
});

// The bound is a measurement (docs/backend-formats.md): a refresh past it arrives cold, and the shape check above would not
// notice a changed number.
test('only the pipe drivers offer idle maintenance, with their measured bounds', () => {
  // pi-native reads the installed Pi (#861): none found here, so the answer does not depend on this machine.
  const answers = Object.fromEntries(READY.map(b => [b.id, b.idleMaintenance({ exe: null })]));
  const { 'claude-native': claude, 'pi-native': pi, 'codex-native': codex, ...rest } = answers;
  assert.deepEqual(codex, { cacheClass: '30m', maxRefreshMs: 25 * 60 * 1000, warm: true, compact: true, callsCold: true });
  assert.deepEqual(claude, { cacheClass: '1h', maxRefreshMs: 50 * 60 * 1000, warm: true, compact: true, callsCold: false });
  assert.deepEqual(pi, { cacheClass: '5m', maxRefreshMs: 270 * 1000, warm: true, compact: true, callsCold: true });
  for (const [id, answer] of Object.entries(rest)) assert.equal(answer, null, id);
});

// Spec 46 (#826): every backend answers the session-flow hook pair — `sessionFlow(row)` is `null` to decline, else the
// capabilities, limitations and sources a worker needs; `readSessionFlow` is the pure half. The capability row says the same.
function sessionFlowProblem(b) {
  if (typeof b.sessionFlow !== 'function' || typeof b.readSessionFlow !== 'function') {
    return `${b.id} must answer sessionFlow and readSessionFlow, declining with () => null`;
  }
  if (b.sessionFlow(null) !== null) return `${b.id}: sessionFlow(null) must be null, not a throw or an answer`;
  const a = b.sessionFlow({ filePath: '/x/y.jsonl', folder: 'x', sessionId: 'y' });
  if (a === null) return null;
  // A session that has written nothing yet is a flow with no source, not a decline.
  const bare = b.sessionFlow({ sessionId: 'y' });
  if (!bare || !Array.isArray(bare.sources) || bare.sources.length !== 0) return `${b.id}: a row without a transcript file must answer sources: [], not null`;
  if (!a || !a.capabilities || !Array.isArray(a.limitations) || !Array.isArray(a.sources) || !a.sources.length
    || a.sources.some(s => typeof s.sourceId !== 'string' || typeof s.file !== 'string')) {
    return `${b.id}: sessionFlow must answer null or { capabilities, limitations, sources: [{ sourceId, file }] }`;
  }
  return null;
}

test('every backend answers the session-flow hooks — a decline is () => null', () => {
  for (const b of READY) assert.equal(sessionFlowProblem(b), null);
  assert.match(sessionFlowProblem({ id: 'stub' }), /must answer sessionFlow/);
  assert.match(sessionFlowProblem({ id: 'stub', sessionFlow: () => 'yes', readSessionFlow: () => null }), /sessionFlow\(null\) must be null/);
});

test('the sessionFlow capability row agrees with what the hook answers, and a reader returns a valid snapshot', async () => {
  const { validateSnapshot } = require('../src/shared/flow-snapshot');
  for (const b of READY) {
    const answer = b.sessionFlow({ filePath: '/x/y.jsonl', folder: 'x', sessionId: 'y' });
    const state = b.capabilities.sessionFlow.state || b.capabilities.sessionFlow;
    assert.equal(answer === null, state === 'no', `${b.id}: the sessionFlow row says ${state} but the hook ${answer === null ? 'declines' : 'answers'}`);
    if (answer) {
      const snap = await b.readSessionFlow(answer.sources, {}); // a streaming reader answers a promise, a stub a value
      assert.deepEqual(validateSnapshot(snap).errors, [], b.id);
      assert.deepEqual(snap.capabilities, answer.capabilities, `${b.id}: the reader and sessionFlow must state the same capabilities`);
    }
  }
});

// Spec 47 (#870): every backend answers `reportsChanges` with a boolean, the capability row says the same, and a driver
// gives its owner's answer (its transcript is the owner's).
test('every backend answers reportsChanges, and the sessionChanges row agrees', () => {
  const expected = { claude: true, 'claude-native': true, codex: true, 'codex-native': true, pi: true, 'pi-native': true, hermes: false, agy: false };
  assert.deepEqual(Object.fromEntries(READY.map(b => [b.id, b.reportsChanges])), expected);
  for (const b of READY) {
    const state = b.capabilities.sessionChanges.state || b.capabilities.sessionChanges;
    assert.equal(state === 'no', b.reportsChanges === false, `${b.id}: the sessionChanges row says ${state} but reportsChanges is ${b.reportsChanges}`);
  }
});

// A stored row is read again only when its parser's number moves (`.claude/rules/db.md`). #951 moved all five; a number that goes back, or
// moves alone where a shared field changed, shows here.
test('the version of every parser, pinned', () => {
  const own = READY.filter((b) => !b.transcriptsOf);
  assert.deepEqual(Object.fromEntries(own.map((b) => [b.id, b.PARSER_SCHEMA_VERSION])), { claude: 16, codex: 13, pi: 13, hermes: 6, agy: 5 });
});

// #951: what every backend keeps of the search text an older version stored, where nothing else is left of the session.
test('every backend answers keepOldSearchText, pinned per backend, and a template gives its base\'s answer', () => {
  const claude = 'one\n<bash-stdout>OUT</bash-stdout><bash-stderr></bash-stderr>\ntwo';
  const codex = 'one\n<user_shell_command>\n<command>ls</command>\n<result>OUT</result>\n</user_shell_command>\ntwo';
  const owner = { claude: ['one\n\ntwo', codex], codex: [claude, 'one\n<user_shell_command>\n<command>ls</command>\ntwo'], pi: ['', ''], hermes: ['', ''], agy: [claude, codex] };
  for (const b of READY) {
    const template = backends.profileToDescriptor({ id: `tpl-${b.id}`, name: 'A template', backendId: b.id });
    for (const x of [b, template]) assert.deepEqual([claude, codex].map((t) => x.keepOldSearchText(t)), owner[b.transcriptsOf || b.id], x.id);
  }
  assert.equal(backends.get('codex').keepOldSearchText('one\n<user_shell_command><command>ls</command><result>cut'), 'one\n<user_shell_command><command>ls</command>');
});

// #951: every backend answers `reportsTurns` with a boolean: does its parser put the session's text per turn into
// `row.searchTurns`? A driver gives its owner's answer, a template its base's.
test('every backend answers reportsTurns, pinned per backend, and a template gives its base\'s answer', () => {
  const expected = { claude: true, 'claude-native': true, codex: true, 'codex-native': true, pi: true, 'pi-native': true, hermes: true, agy: true };
  assert.deepEqual(Object.fromEntries(READY.map(b => [b.id, b.reportsTurns])), expected);
  for (const b of READY) {
    const template = backends.profileToDescriptor({ id: `tpl-${b.id}`, name: 'A template', backendId: b.id });
    assert.equal(template.reportsTurns, b.reportsTurns, `a template on ${b.id}`);
  }
});

// Spec 48 (#877): every backend states what its stored input means next to its cache counts (`cacheAccounting`: additive,
// included, none, or null for a decline) and which cost statuses are settled (`costSettled`). Pinned per backend from the T1
// measurement; a driver gives its owner's answer. Not a blanket assertion, so moving one backend fails by name.
const CACHE_ACCOUNTING_PINNED = { claude: 'additive', 'claude-native': 'additive', codex: 'included', 'codex-native': 'included', pi: 'additive', 'pi-native': 'additive', hermes: 'additive', agy: 'none' };
// What each parser writes into `session_cache.costStatus`: Claude, Codex and agy nothing; Pi 'estimated' or nothing; Hermes the store's own word.
const SETTLED_PINNED = {
  claude: [], 'claude-native': [], codex: [], 'codex-native': [], pi: [], 'pi-native': [], agy: [],
  hermes: ['actual', 'settled', 'final', 'confirmed', 'billed'],
};
// Spec 48 V11 (#883): every backend answers `reportsUsageWindows`; only the two that report a window length and a reset say yes.
const USAGE_WINDOWS_PINNED = { claude: true, codex: true, 'claude-native': false, 'codex-native': false, pi: false, 'pi-native': false, hermes: false, agy: false };
test('every backend declares reportsUsageWindows, pinned per backend', () => {
  assert.deepEqual(Object.fromEntries(READY.map(b => [b.id, b.reportsUsageWindows])), USAGE_WINDOWS_PINNED);
});

test('every backend declares cacheAccounting and costSettled, pinned per backend', () => {
  const { CACHE_ACCOUNTING } = require('../src/backends/cache-accounting');
  assert.deepEqual(Object.fromEntries(READY.map(b => [b.id, b.cacheAccounting])), CACHE_ACCOUNTING_PINNED);
  const WORDS = ['actual', 'settled', 'final', 'confirmed', 'billed', 'estimated', 'pending', 'n/a', 'ACTUAL', '', null, undefined, 'unknown'];
  for (const b of READY) {
    assert.ok(Object.prototype.hasOwnProperty.call(b, 'cacheAccounting'), `${b.id} must declare cacheAccounting (null to decline)`);
    assert.ok(b.cacheAccounting === null || CACHE_ACCOUNTING.includes(b.cacheAccounting), `${b.id}.cacheAccounting must be one of ${CACHE_ACCOUNTING.join('/')} or null`);
    assert.equal(typeof b.costSettled, 'function', `${b.id} must declare costSettled (() => false when no status is settled)`);
    const settled = WORDS.filter(w => b.costSettled(w) === true).map(w => String(w).toLowerCase());
    assert.deepEqual([...new Set(settled)].sort(), [...SETTLED_PINNED[b.id]].sort(), `${b.id}: settled statuses`);
  }
});

// `idleMaintenance` is in NOT_INHERITED (test/template-descriptor-shape.test.js) because a template cannot run on a pipe driver.
// That holds through `BASE_IDS` in src/backends/profiles.js; widening it would make a template a pipe session that declares
// the capability row without the hook, so forward the hook or decline the row when this fails.
test('a template cannot be based on a pipe driver', () => {
  const profiles = require('../src/backends/profiles');
  for (const backendId of ['claude-native', 'pi-native', 'codex-native']) {
    const answer = profiles.validateProfile({ id: 'probe', name: 'probe', backendId });
    assert.equal(answer.ok, false, backendId);
    assert.match(answer.error, /unknown backend/, backendId);
  }
});

// #803: the Plugins manager asks each backend for its installed plugins (`listPlugins`) and its apps
// (`listApps`). Both are answered by every backend — a function, or `null` to decline: a backend that
// declines plugins is shown from its `listResources` plugin rows without a state. Only Claude and Codex read
// an on/off today (spec 40 F4), and their drivers forward the same answer.
test('every backend answers listPlugins and listApps — a function, or null to decline', () => {
  for (const b of READY) {
    for (const hook of ['listPlugins', 'listApps']) {
      assert.ok(hook in b, `${b.id} must answer ${hook}, declining with null`);
      assert.ok(b[hook] === null || typeof b[hook] === 'function', `${b.id}.${hook} is null or a function`);
    }
  }
});

test('listPlugins: Claude and Codex read a state, their drivers forward it, the rest decline', () => {
  const byId = Object.fromEntries(READY.map(b => [b.id, b]));
  assert.equal(typeof byId.claude.listPlugins, 'function');
  assert.equal(typeof byId.codex.listPlugins, 'function');
  assert.equal(byId['claude-native'].listPlugins, byId.claude.listPlugins);
  assert.equal(byId.agy.listPlugins, null);
  assert.equal(byId.hermes.listPlugins, null);
  assert.equal(byId.pi.listPlugins, null);
  assert.equal(byId['pi-native'].listPlugins, null);
});

// Spec 36, slice D: `externalMcpTakes` says what a project's external MCP servers get through a backend. Every
// backend answers it — `null` for no channel (carries no transports), else `{ transports, cwd }`. A backend with
// the injection quartet takes exactly the transports it accepts; Pi takes servers through the resources extension
// without the quartet, which is why this is a declaration of its own. test/external-mcp-takes.test.js pins it
// against the emitters.
test('every backend answers externalMcpTakes — null or { transports, cwd }, in step with acceptsMcpTransports', () => {
  for (const b of READY) {
    assert.ok('externalMcpTakes' in b, `${b.id} must answer externalMcpTakes, declining with null`);
    const t = b.externalMcpTakes;
    if (t === null) {
      assert.notEqual(b.providesMcpInjection, true, `${b.id} injects MCP servers, so externalMcpTakes cannot be null`);
      continue;
    }
    assert.ok(t && typeof t === 'object' && !Array.isArray(t), `${b.id}: externalMcpTakes is null or an object`);
    assert.ok(Array.isArray(t.transports) && t.transports.length > 0
      && t.transports.every(x => x === 'http' || x === 'stdio'), `${b.id}: transports is a non-empty list of 'http' / 'stdio'`);
    assert.equal(typeof t.cwd, 'boolean', `${b.id}: cwd is a boolean`);
    if (b.providesMcpInjection === true) {
      // Every transport the quartet accepts is one the backend takes. A transport it takes BESIDE the quartet
      // needs a second channel, and the only one is the per-spawn session resources (Pi's stdio section, #808);
      // test/external-mcp-takes.test.js reads both channels and pins what each keeps.
      const extra = t.transports.filter((x) => !b.acceptsMcpTransports.includes(x));
      assert.ok(b.acceptsMcpTransports.every((x) => t.transports.includes(x)),
        `${b.id}: every transport in acceptsMcpTransports must be in externalMcpTakes.transports`);
      assert.ok(!extra.length || b.providesSessionResources === true,
        `${b.id}: externalMcpTakes names ${extra.join(', ')} beside the quartet, but there is no other channel (providesSessionResources)`);
    }
  }
});

// The binding must never be able to break a launch: no URL (server not up yet), no directory, no tag — all
// of them mean "no binding", which is the conservative path the core already handles.
test('buildLiveBinding declines rather than throwing when it cannot bind', () => {
  for (const b of READY) {
    if (b.supportsLiveRebinding !== true) continue;
    assert.equal(b.buildLiveBinding({}), null, `${b.id}: no inputs must mean no binding`);
    assert.equal(b.buildLiveBinding({ tag: 't', url: 'http://127.0.0.1:1/x' }), null, `${b.id}: no dir must mean no binding`);
    assert.equal(b.buildLiveBinding({ dir: os.tmpdir(), tag: 't' }), null, `${b.id}: no url must mean no binding`);
    // And releasing something that was never created is a no-op, not a throw.
    assert.doesNotThrow(() => b.releaseLiveBinding(null));
    assert.doesNotThrow(() => b.releaseLiveBinding(path.join(os.tmpdir(), 'switchboard-no-such-binding.json')));
  }
});

// #569 — the same rule for the second pair, and for the same reason: the templates are a convenience, and a
// launch must never fail over one. No directory, no tag, no convention directories all mean "no templates",
// which is what every session did before this existed.
test('buildPromptTemplates declines rather than throwing when it cannot write', () => {
  for (const b of READY) {
    if (b.providesPromptTemplates !== true) continue;
    assert.equal(b.buildPromptTemplates({}), null, `${b.id}: no inputs must mean no templates`);
    assert.equal(b.buildPromptTemplates({ tag: 't' }), null, `${b.id}: no dir must mean no templates`);
    assert.equal(b.buildPromptTemplates({ dir: os.tmpdir() }), null, `${b.id}: no tag must mean no templates`);
    // And releasing something that was never created is a no-op, not a throw.
    assert.doesNotThrow(() => b.releasePromptTemplates(null));
    assert.doesNotThrow(() => b.releasePromptTemplates(path.join(os.tmpdir(), 'switchboard-no-such-templates')));
  }
});

// #632/#634 — and for the session resources, with one more decline: the subagent tool is OFF unless the
// options switch it on and a source only comes with a resolver, so options that say nothing must mean
// nothing given and no file written.
test('buildSessionResources declines rather than throwing, and gives nothing unless asked', () => {
  for (const b of READY) {
    if (b.providesSessionResources !== true) continue;
    assert.equal(b.buildSessionResources({}), null, `${b.id}: no inputs must mean nothing given`);
    assert.equal(b.buildSessionResources({ tag: 't', options: { subagentTool: true } }), null, `${b.id}: no dir must mean no file`);
    assert.equal(b.buildSessionResources({ dir: os.tmpdir(), options: { subagentTool: true } }), null, `${b.id}: no tag must mean no file`);
    assert.equal(b.buildSessionResources({ dir: os.tmpdir(), tag: 't' }), null, `${b.id}: no options must mean nothing given`);
    assert.equal(b.buildSessionResources({ dir: os.tmpdir(), tag: 't', options: {} }), null, `${b.id}: unset options must mean nothing given`);
    assert.doesNotThrow(() => b.releaseSessionResources(null));
    assert.doesNotThrow(() => b.releaseSessionResources(path.join(os.tmpdir(), 'switchboard-no-such-resources.ts')));
  }
});

// #241: a SWITCHBOARD_STORE_* override moves where Switchboard LOOKS. Where the CLI WRITES is the CLI's
// own business, and each CLI names that with its own variable(s) — so the backend declares them, the core
// just merges the answer into the PTY env. Two halves matter equally: an isolated run must hand the CLI a home
// INSIDE the isolated tree, and a normal run must hand it nothing at all (an unasked-for CLAUDE_CONFIG_DIR
// would silently redirect a real session). A backend whose CLI has no such variable declines (agy).
// #512: WHEN a backend's store record appears is the backend's answer, not an assumption in the core.
// The old assumption ("within seconds of the spawn") was measurably wrong for Codex — its rollout is
// written with the first turn — and a healthy session picked up the "this backend cannot see you" dot a
// minute after launch because of it. Only the store-derived backends are asked: Claude owns its session
// id and reports state through the terminal, so it is never unpaired in this sense.
test('every store-derived backend declares when its record appears (#512)', () => {
  const { RECORD_APPEARS_AT } = require('../src/app/terminal/live-record-notice');
  const derived = READY.filter(b => typeof b.matchLiveSession === 'function' && typeof b.liveState === 'function');
  assert.ok(derived.length >= 4, 'expected the store-derived backends to be registered');

  for (const b of derived) {
    assert.ok(
      RECORD_APPEARS_AT.includes(b.recordAppearsAt),
      `${b.id}: recordAppearsAt must be one of ${RECORD_APPEARS_AT.join(' / ')}, got ${b.recordAppearsAt}`,
    );
  }

  // Pinned by name, the same shape as the maps above and for the same reason: changing an answer changes
  // WHEN a user is warned, so it has to fail here and say so out loud rather than drift. codex and agy
  // are measured (the rollout, the conversation database); hermes and pi hold the default, which their
  // descriptors label as a default rather than as a measurement.
  const byId = Object.fromEntries(derived.map(b => [b.id, b.recordAppearsAt]));
  assert.deepEqual(byId, { codex: 'first-turn', agy: 'first-turn', hermes: 'spawn', pi: 'spawn' });
});

test('every backend declares cliHomeEnv — an isolated CLI home or an honest null (#241)', () => {
  const STORE_VAR = {
    claude: 'SWITCHBOARD_STORE_CLAUDE',
    codex: 'SWITCHBOARD_STORE_CODEX',
    hermes: 'SWITCHBOARD_STORE_HERMES',
    pi: 'SWITCHBOARD_STORE_PI',
    agy: 'SWITCHBOARD_STORE_AGY',
  };
  const demo = path.join(os.tmpdir(), 'switchboard-cli-home-test');

  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.cliHomeEnv, 'function', `${id} must declare cliHomeEnv (return null if its CLI has no home variable)`);

    // Half one — NOT isolated: nothing may be injected, whatever else is in the environment.
    const storeVar = STORE_VAR[id];
    const saved = storeVar ? process.env[storeVar] : undefined;
    if (storeVar) delete process.env[storeVar];
    assert.equal(b.cliHomeEnv(), null, `${id}: without its store override the launch must carry no home variable`);

    // Half two — isolated: either an honest decline, or a home that actually points INTO the isolated tree.
    if (storeVar) {
      process.env[storeVar] = path.join(demo, id, 'sessions');
      const env = b.cliHomeEnv();
      if (env !== null) {
        assert.equal(typeof env, 'object', `${id}.cliHomeEnv() returns an env object or null`);
        const keys = Object.keys(env);
        assert.ok(keys.length >= 1, `${id}: at least one CLI home/store variable`);
        for (const key of keys) {
          assert.ok(
            path.resolve(env[key]).startsWith(path.resolve(demo)),
            `${id}: ${key}=${env[key]} must point inside the isolated store, not at the user's real home`,
          );
        }
      }
      if (saved === undefined) delete process.env[storeVar]; else process.env[storeVar] = saved;
    }
  }
});

test('every backend answers prepareIsolatedHome, and only the Claude family has something to give (#938)', () => {
  const answers = Object.fromEntries(READY.map(b => [b.id, b.prepareIsolatedHome === null ? null : typeof b.prepareIsolatedHome]));
  for (const [id, answer] of Object.entries(answers)) assert.equal(answer, /^claude/.test(id) ? 'function' : null, id);
});

// #193: session lineage is a NEUTRAL feature — the core stamps lineageParentId at one sink by calling each
// backend's resolveLineage(row). Every backend must ANSWER the hook, even if only to decline (return null),
// so no backend's provenance can quietly hard-wire itself into the core. A backend that DOES record a link
// returns { lineageParentId, lineageKind }; one that does not (or cannot verify it) returns null on purpose.
test('every backend declares resolveLineage — a link shape or an honest null', () => {
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.resolveLineage, 'function', `${id} must declare resolveLineage (return null if it records none)`);
    // A bare/empty row must not throw and must not invent a link.
    const bare = b.resolveLineage({});
    assert.ok(bare === null || (bare && typeof bare.lineageParentId === 'string' && typeof bare.lineageKind === 'string'),
      `${id}.resolveLineage({}) must be null or a { lineageParentId, lineageKind } pair`);
    assert.equal(b.resolveLineage(null), null, `${id}.resolveLineage(null) must be null, not a throw`);
  }
});

// #229: what a session OPENED with is the same shape of question as lineage — it is about a backend's own
// store, so the backend answers and the core passes the answer to the renderer. That is what keeps a
// transcript grammar out of `src/renderer/**`, where no guard could see it: the backend-id check has no id
// to find and the path guard has no store layout to find. A backend that has not measured its own format
// declines, and declining is an answer.
test('every backend declares openedWithCommand — a command string or an honest null', () => {
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.openedWithCommand, 'function',
      `${id} must declare openedWithCommand (return null if it records no such thing)`);
    assert.equal(b.openedWithCommand({}), null, `${id}.openedWithCommand({}) must be null`);
    assert.equal(b.openedWithCommand(null), null, `${id}.openedWithCommand(null) must be null, not a throw`);
    // A prompt is never a command, whatever a backend's format looks like.
    assert.equal(b.openedWithCommand({ summary: 'rewrite the parser' }), null,
      `${id}.openedWithCommand must not answer for a row carrying a real prompt`);
    const answer = b.openedWithCommand({ summary: '/clear' });
    assert.ok(answer === null || typeof answer === 'string',
      `${id}.openedWithCommand must answer null or a string`);
  }
});

// #620: how full a session's context window is decides the health badge, and a backend that cannot say
// shows none. The backend answers from its own store — a reported window, a catalog, a model table — and a
// backend that cannot read its last turn declines. What no backend may do is invent a window for a row that
// names no model, or throw on one.
test('every backend declares contextWindow — a window or an honest null', () => {
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.contextWindow, 'function',
      `${id} must declare contextWindow (return null if it cannot read the last turn)`);
    assert.equal(b.contextWindow(null), null, `${id}.contextWindow(null) must be null, not a throw`);
    assert.equal(b.contextWindow({}), null, `${id}.contextWindow({}) must be null — a row naming no model has no window`);
  }
});

// #754: what a RESUME launches on. The hook is asked once, on the resume of one session, and answers a patch
// of launch options (`{ options, label }`) or declines with null. Every backend answers; none throws on a
// row that names nothing. A real answer is async and bounded (the core awaits it with a timeout), so a hook may
// return a promise: it is awaited here the way the core awaits it.
test('every backend declares resumeLaunchOptions — a patch or an honest null', async () => {
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.resumeLaunchOptions, 'function',
      `${id} must declare resumeLaunchOptions (return null if it cannot read the model a session last ran on)`);
    for (const row of [null, {}]) {
      assert.equal(await b.resumeLaunchOptions(row, {}), null, `${id}.resumeLaunchOptions(${JSON.stringify(row)}) must be null, not a throw`);
    }
    assert.equal(await b.resumeLaunchOptions(null), null, `${id}.resumeLaunchOptions(null) with no context must be null`);
  }
});

// #754 (binding owner performance rule): the hook runs on the click, in the main process. Whatever it reads, it
// reads through `readFileTailAsync` — never a synchronous fs call. A source check of the hook's own text, comments
// stripped by the shared scanner. It errs towards CATCHING: any `*Sync` call and `readFileTail` (the sync tail
// reader) count, and `readFileTailAsync` does not. LIMIT: a call hidden in a helper the hook delegates to is
// not seen; the hook's body is what is read, so a helper a hook calls must be async by the same rule.
const SYNC_FS_CALL = /\b\w+Sync\b|\breadFileTail\b/g;
function syncFsCallsIn(fn) {
  return [...stripComments(Function.prototype.toString.call(fn)).matchAll(SYNC_FS_CALL)].map(m => m[0]);
}

test('a resumeLaunchOptions hook makes no synchronous fs call', () => {
  const seen = new Set();
  for (const b of backends.list().filter(x => typeof x.resumeLaunchOptions === 'function')) {
    if (seen.has(b.resumeLaunchOptions)) continue;
    seen.add(b.resumeLaunchOptions);
    assert.deepEqual(syncFsCallsIn(b.resumeLaunchOptions), [],
      `${b.id}.resumeLaunchOptions reads synchronously — use readFileTailAsync from src/backends/file-store.js`);
  }
  assert.ok(seen.size > 0);
});

// #507: the recent turns of a session as NEUTRAL messages (`{ messages, partial }`), grammar only — the core groups
// and caps them. Every backend answers; a backend whose reader has not landed declines with null. It never throws
// on a row that names nothing, and it reads through the async tail reader like `resumeLaunchOptions`.
test('every backend declares readTurnDigest — neutral messages or an honest null', async () => {
  for (const b of READY) {
    assert.equal(typeof b.readTurnDigest, 'function',
      `${b.id} must declare readTurnDigest (return null if it cannot read its transcript into neutral messages)`);
    for (const row of [null, {}]) {
      assert.equal(await b.readTurnDigest(row, {}), null, `${b.id}.readTurnDigest(${JSON.stringify(row)}) must be null, not a throw`);
    }
  }
});

test('a readTurnDigest hook makes no synchronous fs call', () => {
  const seen = new Set();
  for (const b of backends.list().filter(x => typeof x.readTurnDigest === 'function')) {
    if (seen.has(b.readTurnDigest)) continue;
    seen.add(b.readTurnDigest);
    assert.deepEqual(syncFsCallsIn(b.readTurnDigest), [],
      `${b.id}.readTurnDigest reads synchronously — use readFileTailAsync from src/backends/file-store.js`);
  }
  assert.ok(seen.size > 0);
});

test('the sync-fs hook guard catches the shapes it exists for, and not prose or the async reader', () => {
  const caught = [
    (row) => fs.readFileSync(row.filePath, 'utf8'),
    (row) => { const fd = fs.openSync(row.filePath, 'r'); return fd; },
    (row, ctx) => { const b = Buffer.alloc(8); fs.readSync(3, b, 0, 8, 0); return b; },
    (row) => fs.statSync(row.filePath).size,
    (row) => (fs.existsSync(row.filePath) ? {} : null),
    (row) => require('../src/backends/file-store').readFileTail(row.filePath, 100, 10),
    (row) => fs.lstatSync(row.filePath),
    async (row) => { const { readFileSync: r } = fs; return r(row.filePath); },
  ];
  for (const fn of caught) assert.ok(syncFsCallsIn(fn).length > 0, `must catch: ${fn}`);
  const clean = [
    // readFileSync only in comments
    async (row) => { /* fs.readFileSync */ return null; // existsSync
    },
    async (row) => (await require('../src/backends/file-store').readFileTailAsync(row.filePath, 100)).text,
  ];
  for (const fn of clean) assert.deepEqual(syncFsCallsIn(fn), [], `must pass: ${fn}`);
});

// #211: the Projects admin remaps and deletes a project's transcripts, and they do not all live in
// Claude's store. It used to reconstruct Claude's path inline (resolveJsonlPath(PROJECTS_DIR, row)) — a
// backend-specific require in the neutral core. Every backend now answers transcriptPathFor(row): a file
// backend hands back row.filePath, Claude reconstructs from folder+id over its own roots, a db backend
// returns null. So the core never reconstructs a Claude path itself.
test('every backend declares transcriptPathFor — a path or an honest null', () => {
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.transcriptPathFor, 'function', `${id} must declare transcriptPathFor`);
    assert.equal(b.transcriptPathFor(null), null, `${id}.transcriptPathFor(null) must be null, not a throw`);
    // A row that carries its own filePath resolves to exactly that, for every backend.
    assert.equal(b.transcriptPathFor({ filePath: '/x/y.jsonl' }), '/x/y.jsonl',
      `${id}.transcriptPathFor must honour a row's own filePath`);
  }
});

// #227: where a backend keeps its plans and its memory/instruction files is DECLARED, not hardcoded to
// ~/.claude in the core. Every backend answers both hooks: plansDir() is a string or null (most have no
// plans store), memorySources(scope) is always an array (a backend with no instruction files returns []).
test('every backend declares plansDir and memorySources — a store or an honest none', () => {
  for (const b of READY) {
    const id = b.id;
    assert.equal(typeof b.plansDir, 'function', `${id} must declare plansDir`);
    const pd = b.plansDir();
    assert.ok(pd === null || typeof pd === 'string', `${id}.plansDir() must be a string path or null`);
    // #450: plansDir takes a SCOPE. A project can point its CLI at a plans directory of its own, and a
    // hook that only ever answered globally would hide exactly those plans. Every backend answers for
    // both — with a path, or with an honest null.
    const scopedPlansDir = b.plansDir({ projectPath: '/tmp/demo' });
    assert.ok(scopedPlansDir === null || typeof scopedPlansDir === 'string',
      `${id}.plansDir(scope) must be a string path or null`);
    assert.doesNotThrow(() => b.plansDir(null), `${id}.plansDir(null) must not throw`);
    assert.doesNotThrow(() => b.plansDir({}), `${id}.plansDir({}) must not throw`);

    assert.equal(typeof b.memorySources, 'function', `${id} must declare memorySources`);
    // Global scope and a per-project scope both return arrays and never throw.
    assert.ok(Array.isArray(b.memorySources({ projectPath: null, storeFolders: [] })), `${id}.memorySources(global) must be an array`);
    const perProject = b.memorySources({ projectPath: '/tmp/demo', storeFolders: [] });
    assert.ok(Array.isArray(perProject), `${id}.memorySources(project) must be an array`);
    for (const s of perProject) {
      assert.ok(s && (s.kind === 'dir' || s.kind === 'file') && typeof s.path === 'string',
        `${id}.memorySources returns { kind:'dir'|'file', path } entries`);
    }
    assert.ok(Array.isArray(b.memorySources(null)), `${id}.memorySources(null) must not throw`);
  }
});

// #449: a plan document names no project, so the project comes from the session that wrote it — and the
// session records the plan under a reference only its own backend can derive from the file. `planRef` is
// that derivation, optional and bound to `plansDir`: a backend with no plans store has nothing to name,
// and one that has a store but declares no `planRef` gets no attribution rather than a guessed one.
test('planRef belongs to a backend that has a plans store, and answers with a string or null', () => {
  for (const b of READY) {
    const id = b.id;
    if (typeof b.planRef !== 'function') {
      continue; // declining is a valid answer — the plans then list without a project
    }
    assert.ok(b.plansDir(), `${id} declares planRef but no plansDir — a reference to plans it does not keep`);
    const ref = b.planRef(require('path').join(b.plansDir(), 'some-plan.md'));
    assert.ok(ref === null || typeof ref === 'string', `${id}.planRef() must be a string or null`);
    assert.doesNotThrow(() => b.planRef(''), `${id}.planRef must survive an empty path`);
    assert.doesNotThrow(() => b.planRef(null), `${id}.planRef must survive a missing path`);
  }
});

// #450: a backend that can be pointed at a project's plans directory declares `planDirSetup` and answers
// with the file it needs changed, its current contents and what they would become — the CLI's config
// format is the CLI's business, and a `.claude` literal in the core is exactly what the neutrality guard
// exists to catch. Optional; a backend that writes no plans declares nothing.
test('planDirSetup describes a whole file, or declines', () => {
  const path2 = require('path');
  for (const b of READY) {
    const id = b.id;
    if (typeof b.planDirSetup !== 'function') continue;
    const res = b.planDirSetup({ projectPath: path2.join(os.tmpdir(), 'sb-plan-setup'), planDir: '.plans', shared: false });
    assert.ok(res && typeof res === 'object', `${id}.planDirSetup must answer with an object`);
    if (res.ok === false) { assert.ok(res.error, `${id}: a refusal needs a reason`); continue; }
    assert.equal(typeof res.file, 'string', `${id}.planDirSetup must name the file it would write`);
    assert.equal(typeof res.after, 'string', `${id}.planDirSetup must return the file as it would become`);
    // The whole file, not a patch: it is someone else's configuration and only one key is ours.
    assert.doesNotThrow(() => JSON.parse(res.after), `${id}: the result must be a valid settings file`);
    assert.equal(JSON.parse(res.after).plansDirectory, '.plans', `${id}: the directory has to reach the file`);
    assert.equal(typeof res.unchanged, 'boolean', `${id}: say whether this would change anything`);
    // A missing project is a question it cannot answer, not a crash.
    assert.doesNotThrow(() => b.planDirSetup({}), `${id}.planDirSetup({}) must not throw`);
  }
});

// #211: per-project config/meta is an OPTIONAL capability. A backend that keeps a projects table in its
// own config (Claude's ~/.claude.json) declares projectMeta; one that keeps none declares nothing, and
// the admin shows no columns for it rather than borrowing Claude's. When present, it must be complete.
test('a backend that declares projectMeta declares the whole capability', () => {
  for (const b of READY) {
    if (!b.projectMeta) continue;
    const id = b.id;
    for (const fn of ['getMany', 'knownProjects', 'has', 'rename', 'remove']) {
      assert.equal(typeof b.projectMeta[fn], 'function', `${id}.projectMeta.${fn} must be a function`);
    }
    assert.ok(b.projectMeta.getMany([]) instanceof Map, `${id}.projectMeta.getMany([]) must be a Map`);
    assert.ok(Array.isArray(b.projectMeta.knownProjects()), `${id}.projectMeta.knownProjects() must be an array`);
  }
});

test('every backend that names its own sessions implements ALL THREE identity hooks (D17)', () => {
  // Two hooks is the resume bug: matchLiveSession only accepts records born after the spawn, which a
  // resumed session's record never is, so it claims the NEXT new session's record instead.
  for (const b of READY) {
    const id = b.id;
    const names = typeof b.matchLiveSession === 'function';
    if (!names) continue;
    assert.equal(typeof b.liveRefFor, 'function', `${id} adopts ids, so it needs liveRefFor (resume)`);
    assert.equal(typeof b.liveState, 'function', `${id} needs liveState`);
  }
});

// #568: two backends over one store cannot both own its rows. The one that only DRIVES the binary names the
// owner, and declares nothing that would make it a second reader of that store: no discovery (the scan
// would reconcile it and flip every row's backend on each pass), no parser, and none of the live-record
// hooks (adopt.js would claim a record for it by birth time, and a file-tail liveState would compete with
// the edges its own pipe reports). It is driven over a transport, so it says which.
test('a backend that drives another backend\'s transcripts owns none of them', () => {
  const driving = READY.filter(b => b.transcriptsOf);
  assert.ok(driving.length >= 1, 'the runtime-driven Pi is registered (#568)');
  for (const b of driving) {
    const owner = READY.find(o => o.id === b.transcriptsOf);
    assert.ok(owner, `${b.id}: transcriptsOf names '${b.transcriptsOf}', which is not a ready backend`);
    assert.ok(!owner.transcriptsOf, `${b.id}: its owner must own its transcripts, not drive someone else's`);
    assert.equal(typeof b.transport, 'string', `${b.id}: a backend that only drives a binary says over what`);
    for (const hook of ['discoverSessions', 'parseSession', 'parseSessionIncremental', 'watchTargets',
      'matchLiveSession', 'liveRefFor', 'liveState']) {
      assert.equal(b[hook], undefined, `${b.id}: must not declare ${hook} — the rows are ${owner.id}'s`);
    }
    // The rows it opens are the owner's rows, so the questions asked of a row get the owner's answers.
    for (const hook of ['transcriptPathFor', 'resolveLineage', 'contextWindow', 'deleteSessions', 'rewriteProjectPath']) {
      assert.equal(b[hook], owner[hook], `${b.id}: ${hook} must be ${owner.id}'s own, not a copy`);
    }
  }
});

// #761: the short name of how a driver opens its owner's rows ("GUI"). Only a driver is a mode of something.
test('exactly the backends that drive another backend transcripts declare a modeLabel', () => {
  for (const b of READY) {
    if (b.transcriptsOf) {
      assert.ok(typeof b.modeLabel === 'string' && b.modeLabel.trim(), `${b.id}: a driver declares a non-empty modeLabel`);
    } else {
      assert.equal(b.modeLabel, undefined, `${b.id}: only a backend with transcriptsOf is a mode, so it declares no modeLabel`);
    }
  }
});

test('every file-mode backend exposes the incremental-parse contract with a schema version (§5.10)', () => {
  for (const b of FILE_MODE) {
    const id = b.id;
    assert.equal(typeof b.parseSessionIncremental, 'function', `${id} must expose the incremental parse`);
    assert.equal(typeof b.PARSER_SCHEMA_VERSION, 'number', `${id} must version its parser`);
    // The contract is a SHAPE, not just a name: an invalid handle returns `{ row, parseState }`, never a
    // bare null or a backend-private shape — else a generic consumer reads `undefined.row` off it. #188
    // shipped exactly that latent trap (Claude's wrapper returned `{session,next}`/null); this catches it.
    const out = b.parseSessionIncremental({ kind: 'not-a-real-handle' });
    assert.ok(out && typeof out === 'object' && 'row' in out && 'parseState' in out,
      `${id}.parseSessionIncremental must return { row, parseState }, got ${JSON.stringify(out)}`);
  }
  // Every ready backend versions its parser, file-mode or not: the scan's staleness gate keys on it.
  for (const b of READY) {
    assert.equal(typeof b.PARSER_SCHEMA_VERSION, 'number', `${b.id} must version its parser`);
  }
});

// --- the tail-window bug, checked on the OTHER backend it was never checked on -------------------

test('Codex stays BUSY when its turn has out-written the tail window', () => {
  // A working Codex writes reasoning + tool output into the rollout, so `task_started` scrolls out of a
  // fixed 64KB tail long before `task_complete` arrives. The old reader then returned IDLE — actively
  // pushing the wrong edge while Codex worked.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tail-'));
  const file = path.join(dir, 'rollout.jsonl');
  try {
    const lines = [
      JSON.stringify({ timestamp: '2026-07-12T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    ];
    // ...then 200 KB of turn output, no completion event.
    const chunk = 'y'.repeat(4000);
    for (let i = 0; i < 50; i++) {
      lines.push(JSON.stringify({ timestamp: '2026-07-12T10:00:0' + (i % 10) + '.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: chunk }] } }));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');

    assert.equal(codexState.deriveStateFromFileTail(file), 'busy',
      'the turn is still running — the window must grow until the lifecycle event is in view');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex says NOTHING rather than "idle" when no lifecycle event exists at all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tail2-'));
  const file = path.join(dir, 'rollout.jsonl');
  try {
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: '/p' } }) + '\n');
    assert.equal(codexState.deriveStateFromFileTail(file), null,
      'no evidence is not evidence of idleness — the caller must be left to keep the last known state');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// --- the liveness signal (D21), checked on both store-derived backends ---------------------------

test('a long SILENT turn stays busy on every store-derived backend while its PTY still talks', () => {
  const hermes = require('../src/backends/hermes/state');
  const pi = require('../src/backends/pi/state');
  const now = Date.now();
  const longAgo = now - 10 * 60 * 1000;   // well past every activity window

  // Hermes: a turn IS running (the prompt is unanswered), but nothing has been written for ten minutes.
  // The row has to SAY the turn is running — "not ended" never meant that, because `ended_at` is null on
  // every Hermes session, answered or not (#165). The trailing user prompt is what says it.
  const running = { isEnded: false, lastRole: 'user', lastActivityMs: longAgo };
  assert.equal(hermes.deriveState(running, now), 'idle');
  assert.equal(hermes.deriveState(running, now, { lastOutputMs: now - 5000 }), 'busy',
    'Hermes never states that a turn is RUNNING — a silent long turn needs the liveness signal too');

  // Pi: same shape, from the transcript side.
  const last = new Date(longAgo).toISOString();
  assert.equal(pi.deriveState({ lastRole: 'user', lastEntryAt: last }, now), 'idle');
  assert.equal(pi.deriveState({ lastRole: 'user', lastEntryAt: last }, now, { lastOutputMs: now - 5000 }), 'busy');

  // And output NEVER creates a busy state out of an answered turn.
  assert.equal(hermes.deriveState({ isEnded: true, lastActivityMs: now }, now, { lastOutputMs: now }), 'idle');
});

test('...but the terminal cannot hold a turn busy FOR EVER — every net has a ceiling (#166)', () => {
  // `lastOutputMs` is refreshed on every PTY data chunk, and that includes a spinner frame, a clock, an
  // echoed keystroke, a repaint. So a session STUCK in the running-turn branch — a store row that never
  // got its closing message: a crash, a lost write, a state we misread — stayed at "working" for ever, as
  // long as its TUI twitched once a minute. That is the "permanently working" failure this repo has
  // already shipped twice, through a third door.
  //
  // Past the ceiling the STORE is the state. Output was only ever the tie-breaker.
  const hermes = require('../src/backends/hermes/state');
  const pi = require('../src/backends/pi/state');
  const now = Date.now();

  for (const [name, mod] of [['hermes', hermes], ['pi', pi]]) {
    const ceiling = mod.OUTPUT_LIVENESS_CEILING_MS;
    assert.ok(ceiling > mod.ACTIVITY_WINDOW_MS,
      `${name}: a ceiling at or below the activity window would cancel the net it is bounding`);
    assert.ok(ceiling > mod.OUTPUT_LIVENESS_MS, `${name}: and it must outlive the liveness window itself`);
  }

  // A turn silent for just under the ceiling, with a chatty terminal: still busy — this is the case the
  // net exists for.
  const justUnder = now - (hermes.OUTPUT_LIVENESS_CEILING_MS - 30_000);
  assert.equal(
    hermes.deriveState({ isEnded: false, lastRole: 'user', lastActivityMs: justUnder }, now, { lastOutputMs: now }),
    'busy');
  assert.equal(
    pi.deriveState({ lastRole: 'user', lastEntryAt: new Date(justUnder).toISOString() }, now, { lastOutputMs: now }),
    'busy');

  // Past it — and the terminal is STILL talking, right now. Idle anyway.
  const past = now - (hermes.OUTPUT_LIVENESS_CEILING_MS + 1000);
  assert.equal(
    hermes.deriveState({ isEnded: false, lastRole: 'user', lastActivityMs: past }, now, { lastOutputMs: now }),
    'idle', 'hermes: a wedged session must heal itself, whatever its TUI is painting');
  assert.equal(
    pi.deriveState({ lastRole: 'user', lastEntryAt: new Date(past).toISOString() }, now, { lastOutputMs: now }),
    'idle', 'pi: same rule, same reason — fix one, check its sibling');
});

test('a backend that names its own sessions can say whether it knows one yet', () => {
  // The fork bug: Codex, Hermes and Pi name their own sessions, and we only adopt that name once they
  // have written their store record — after the agent's first answer. Fork a session before that, and
  // the only id we hold is OUR id, which means nothing to them: `pi --fork <our-uuid>` answers "No
  // session found" and the user gets a dead tab. `liveRefFor` is what the fork guard asks.
  for (const b of READY) {
    const id = b.id;
    if (typeof b.matchLiveSession !== 'function') continue;   // Claude: our id IS its id
    assert.equal(typeof b.liveRefFor, 'function', `${id} must be able to answer "do you know this session?"`);
    assert.equal(b.liveRefFor('11111111-2222-4333-8444-555555555555'), null,
      `${id} must NOT claim to know an id it never issued`);
  }
});

test('every backend answers where its CLI publishes what changed', () => {
  // #528. Declining is a valid answer — a CLI with no public changelog says `changelogSource: null` —
  // but saying nothing at all is not: an absent field reads as "nobody got round to it", and the
  // report would silently skip that backend for as long as that lasted.
  for (const b of READY) {
    const src = b.changelogSource;
    assert.notEqual(typeof src, 'undefined', `${b.id}: declare a changelogSource, or null if it has none`);
    if (src === null) continue;
    assert.equal(typeof src, 'object', `${b.id}: changelogSource must be an object or null`);
    assert.ok(/^https:\/\//.test(src.url || ''), `${b.id}: changelogSource.url must be an https URL`);
    assert.equal(typeof src.load, 'function', `${b.id}: changelogSource.load() is what the check script calls`);
    assert.equal(typeof src.label, 'string', `${b.id}: changelogSource.label names the source in the report`);
  }
});

// #888: whether a backend's CLI takes a first prompt on its command line is answered by every backend — a function, or
// null with a comment naming why. A function answers an array of strings (appended last by the core) or null (the
// renderer then keeps the text for the user).
test('every backend answers initialPromptArgs, and an answer is strings or a decline', () => {
  for (const b of READY) {
    assert.ok('initialPromptArgs' in b, `${b.id} must answer initialPromptArgs, declining with null`);
    const hook = b.initialPromptArgs;
    if (hook === null) continue;
    assert.equal(typeof hook, 'function', `${b.id}: initialPromptArgs is a function or null`);
    assert.equal(!!b.transport, false, `${b.id}: a pipe backend sends a first prompt as a turn, not on a command line`);
    const out = hook('a first prompt\nover two lines');
    assert.ok(out === null || (Array.isArray(out) && out.length && out.every((a) => typeof a === 'string')),
      `${b.id}: answers strings or null`);
    if (out) assert.equal(out.at(-1), 'a first prompt\nover two lines', `${b.id}: the text is passed whole, as the last argument`);
  }
});
