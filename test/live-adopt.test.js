'use strict';
// Identity adoption for the backends that name their own sessions (T-4.5 / T-5.3).
//
// Codex and Hermes do not accept our session id — they invent their own in their own store. Until the
// two are reconciled the app shows two rows for one session, the pending row never dies, and a resume
// from the sidebar targets an id the tool never had. This is the code that reconciles them, and every
// rule in it exists because of a specific way it went wrong.
//
// It could not be tested while it lived in main.js (Electron). #213 moved it to watch/adopt.js, which
// takes the session map, the registry and the window through ctx.
const test = require('node:test');
const assert = require('node:assert/strict');

const adopt = require('../src/watch/adopt');

// A backend that names its own sessions: it implements all three identity hooks.
function fakeBackend(over = {}) {
  return {
    id: 'codex',
    label: 'Codex',
    axis: 'B',
    matchLiveSession: () => null,
    liveState: () => null,
    liveRefFor: () => null,
    ...over,
  };
}

function setup({ sessions = [], backend = fakeBackend(), echo = null, noticeHooks = true,
                 backendOf = null, registry = null } = {}) {
  const sent = [];
  const activeSessions = new Map(sessions);
  const rekeyed = [];
  const mcpMoved = [];
  // "This backend has no record of the session" is published as a state now (#460), not sent as a toast.
  // Recorded here as the two calls adopt makes, so a test can see both the saying and the taking back.
  const noticed = [];   // [sessionId, message]
  const cleared = [];   // sessionId
  adopt.liveStoreRef.clear();
  adopt.liveBusy.clear();
  adopt.init({
    activeSessions,
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (...a) => sent.push(a) } }),
    // `backends` / `sessionBackends` answer for ONE backend unless a test needs more — a base and a
    // template share a store while carrying different ids (#527), and that only shows with two.
    backends: { get: (id) => (registry ? registry(id) : backend) },
    sessionBackends: {
      get: (id) => ({ backendId: backendOf ? backendOf(id) : 'codex' }),
      rekeySession: (from, to) => rekeyed.push([from, to]),
    },
    rekeyMcpServer: (from, to) => mcpMoved.push([from, to]),
    log: { info() {}, debug() {}, warn() {}, error() {} },
    // The record-only echo to a window of its own (#395). Absent in the older cases on purpose: a ctx
    // without it must not throw.
    sendTimelineSignal: echo ? (id, signal) => echo.push([id, signal]) : undefined,
    // Omitted entirely when `noticeHooks` is false: a ctx without them must not throw, the same
    // contract every other optional hook here has.
    noteMissingStoreRecord: noticeHooks ? (id, message) => noticed.push([id, message]) : undefined,
    clearMissingStoreRecord: noticeHooks ? (id) => cleared.push(id) : undefined,
  });
  return { activeSessions, sent, rekeyed, mcpMoved, backend, noticed, cleared };
}

const live = (over = {}) => ({ _openedAt: Date.now(), _resumed: false, projectPath: '/p', ...over });

test('a spawned session adopts the id the backend gave itself, and the renderer folds the two rows', () => {
  const { activeSessions, sent, rekeyed, mcpMoved } = setup({
    sessions: [['temp-1', live()]],
    backend: fakeBackend({ matchLiveSession: () => ({ sessionId: 'codex-real', ref: '/store/rec.jsonl' }) }),
  });

  adopt.updateBackendLiveStates();

  assert.equal(activeSessions.has('temp-1'), false, 'the temp id is gone');
  assert.equal(activeSessions.get('codex-real')?.realSessionId, 'codex-real', 're-keyed onto the real one');
  assert.deepEqual(rekeyed, [['temp-1', 'codex-real']], 'the backend overlay moved with it');
  assert.deepEqual(mcpMoved, [['temp-1', 'codex-real']], 'and the MCP registration, or a diff is shown under an id no session has (#912)');
  assert.deepEqual(sent.find(([ch]) => ch === 'session-forked'), ['session-forked', 'temp-1', 'codex-real', 'store'],
    'without this the pending row never dies');
  assert.equal(adopt.liveStoreRef.get('codex-real'), '/store/rec.jsonl');
});

// The busy/idle edge on the ADOPTION tick must be addressed to the id the renderer was just re-keyed to,
// not the launch id. liveId used to be read BEFORE claimLiveRecord adopted, so the first edge went to the
// launch id — which the session-forked fold had just retired — and the real card never updated. Because a
// store like agy then stops changing (its turn ended), no later flush ever corrects it and the card is
// stuck on its launch state ("Running"). This pins liveId being read AFTER the claim.
test('the busy edge on the adoption tick carries the adopted id, not the launch id', () => {
  const { sent } = setup({
    sessions: [['temp-1', live()]],
    backend: fakeBackend({
      matchLiveSession: () => ({ sessionId: 'codex-real', ref: '/store/rec.jsonl' }),
      liveState: () => 'busy',
    }),
  });

  adopt.updateBackendLiveStates();

  const busyPushes = sent.filter(([ch]) => ch === 'cli-busy-state');
  assert.deepEqual(busyPushes, [['cli-busy-state', 'codex-real', true]],
    'addressed to the adopted id — not temp-1, which session-forked has just retired');
  assert.equal(adopt.liveBusy.get('codex-real'), true, 'and the dedup map is keyed by the adopted id');
  assert.equal(adopt.liveBusy.has('temp-1'), false, 'nothing left stranded under the launch id');
});

// #155. A new session's record is about to be named BY the backend, so asking "is there a record under
// OUR id?" is guaranteed to come back empty — and liveRefFor walks the whole store, on every watcher
// flush, for every unclaimed session. That walk bought nothing.
test('a NEW session never asks liveRefFor — the answer cannot be yes, and the walk is not free (#155)', () => {
  let asked = 0;
  setup({
    sessions: [['temp-1', live({ _resumed: false })]],
    backend: fakeBackend({
      liveRefFor: () => { asked++; return null; },
      matchLiveSession: () => null,
    }),
  });

  adopt.updateBackendLiveStates();
  assert.equal(asked, 0);
});

// The order matters and the comment says why: matchLiveSession only accepts records born AFTER the
// spawn, so a resumed session's (older) record could never be claimed by it — but it would happily claim
// the NEXT new session's record in the same cwd and collapse two tabs onto one id.
test('a RESUMED session confirms its own record first, and never runs correlation', () => {
  let correlated = 0;
  setup({
    sessions: [['codex-real', live({ _resumed: true })]],
    backend: fakeBackend({
      liveRefFor: (id) => (id === 'codex-real' ? '/store/own.jsonl' : null),
      matchLiveSession: () => { correlated++; return { sessionId: 'someone-else', ref: '/store/other.jsonl' }; },
      liveState: () => 'idle',
    }),
  });

  adopt.updateBackendLiveStates();
  assert.equal(adopt.liveStoreRef.get('codex-real'), '/store/own.jsonl');
  assert.equal(correlated, 0, 'correlation would have stolen the next session\'s record');
});

// A null from liveRefFor is not proof of absence — Hermes' openDb() returns null while its DB is locked,
// and the moment of heaviest write contention is right after a resume. Caching that first "no" would
// leave the session with no busy/idle for good.
test('a resumed session keeps asking until its record answers', () => {
  let calls = 0;
  setup({
    sessions: [['codex-real', live({ _resumed: true })]],
    backend: fakeBackend({
      liveRefFor: () => (++calls >= 3 ? '/store/own.jsonl' : null),
      liveState: () => 'idle',
    }),
  });

  adopt.updateBackendLiveStates();
  assert.equal(adopt.liveStoreRef.has('codex-real'), false, 'locked DB: no answer yet');
  adopt.updateBackendLiveStates();
  adopt.updateBackendLiveStates();
  assert.equal(adopt.liveStoreRef.get('codex-real'), '/store/own.jsonl', 'and it heals on a later flush');
});

test('a record another session already claimed is not offered again', () => {
  const seen = [];
  setup({
    sessions: [['a', live()], ['b', live()]],
    backend: fakeBackend({
      matchLiveSession: ({ claimed }) => {
        seen.push([...claimed]);
        return claimed.has('/store/one.jsonl') ? null : { sessionId: 'one', ref: '/store/one.jsonl' };
      },
    }),
  });

  adopt.updateBackendLiveStates();
  assert.deepEqual(seen[0], [], 'the first asks with nothing claimed');
  assert.deepEqual(seen[1], ['/store/one.jsonl'], 'the second is told what is already taken');
});

test('busy/idle pushes EDGES, not every watcher event', () => {
  let state = 'busy';
  const { sent } = setup({
    sessions: [['codex-real', live({ _resumed: true })]],
    backend: fakeBackend({
      liveRefFor: () => '/store/own.jsonl',
      liveState: () => state,
    }),
  });

  adopt.updateBackendLiveStates();
  adopt.updateBackendLiveStates();   // same state — must say nothing
  state = 'idle';
  adopt.updateBackendLiveStates();

  const busyPushes = sent.filter(([ch]) => ch === 'cli-busy-state');
  assert.deepEqual(busyPushes, [
    ['cli-busy-state', 'codex-real', true],
    ['cli-busy-state', 'codex-real', false],
  ], 'the store fires on every write; the renderer hears only the transitions');
});

test('an exited session drops its claim, so the maps do not grow for the life of the app', () => {
  const session = live({ _resumed: true, realSessionId: 'codex-real' });
  const { activeSessions } = setup({
    sessions: [['codex-real', session]],
    backend: fakeBackend({ liveRefFor: () => '/store/own.jsonl', liveState: () => 'busy' }),
  });

  adopt.updateBackendLiveStates();
  assert.equal(adopt.liveStoreRef.size, 1);
  assert.equal(adopt.liveBusy.get('codex-real'), true);

  session.exited = true;
  adopt.updateBackendLiveStates();
  assert.equal(adopt.liveStoreRef.size, 0, 'and a relaunch re-claims cleanly instead of inheriting a dead ref');
  assert.equal(adopt.liveBusy.size, 0);
  assert.equal(activeSessions.size, 1, 'the session row itself is not this function\'s to remove');
});

test('Claude and plain terminals are skipped — they own their id and report through the terminal', () => {
  let asked = 0;
  setup({
    sessions: [['plain', live({ isPlainTerminal: true })]],
    backend: fakeBackend({ matchLiveSession: () => { asked++; return null; } }),
  });
  adopt.updateBackendLiveStates();

  setup({
    sessions: [['claude-1', live()]],
    backend: { id: 'claude', axis: 'A' },   // no identity hooks at all
  });
  adopt.updateBackendLiveStates();

  assert.equal(asked, 0);
});

// #936: a CLI that states its own state in its terminal is not asked through its store as well. Until its first report it is,
// so a version that reports nothing keeps what it had, and the session is still adopted and followed either way.
test('a session that reports its own state is adopted, but its busy is not read from the store', () => {
  const { createProgramStatus } = require('../src/app/terminal/program-status');
  const own = createProgramStatus({ app: 'x' }, () => {});
  let state = 'busy';
  const { sent, activeSessions } = setup({
    sessions: [['temp-1', live({ _programStatus: own })]],
    backend: fakeBackend({ matchLiveSession: () => ({ sessionId: 'real-1', ref: 'real-1' }), liveRefFor: () => 'real-1', liveState: () => state }),
  });
  const edges = () => sent.filter((m) => m[0] === 'cli-busy-state').map((m) => m[2]);
  adopt.updateBackendLiveStates();
  assert.ok(activeSessions.has('real-1'));
  assert.deepEqual(edges(), [true], 'nothing reported yet: the store answers');
  own.read('\x1b]7501;state=working:app=x\x07');
  state = 'idle';
  adopt.updateBackendLiveStates();
  assert.deepEqual(edges(), [true], 'the store says idle while the CLI says it works');
});

// The sentence says the tab cannot show whether the session works. A tab that reports its own state can.
test('a session that reports its own state gets no "no record" notice', () => {
  const { createProgramStatus } = require('../src/app/terminal/program-status');
  const own = createProgramStatus({ app: 'x' }, () => {});
  own.read('\x1b]7501;state=idle:app=x\x07');
  const { noticed } = setup({
    sessions: [['reports', live({ _openedAt: Date.now() - 60_000, _programStatus: own })], ['silent', live({ _openedAt: Date.now() - 60_000, _programStatus: createProgramStatus({ app: 'x' }, () => {}) })]],
    backend: fakeBackend({ matchLiveSession: () => null }),
  });
  adopt.updateBackendLiveStates();
  assert.deepEqual(noticed.map(([id]) => id), ['silent']);
  assert.equal(adopt.hasUnclaimedStoreSession(), false, 'and the walk of the store does not go on for it');
});

// #527: two unpaired sessions of one backend in one project. The correlation knows a directory and a
// time window, so the session opened FIRST is offered every record — including the one the second
// session's own turn produced. Everything downstream then follows the wrong identity: busy/idle on the
// other card, `realSessionId` naming a conversation that session is not in, and the session that owns
// the record locked out of it for good.
//
// These drive a `matchLiveSession` that behaves like the real one (src/backends/file-store.js): the
// OLDEST unclaimed record in the asked-for directory that is not older than the asking session's window.
// A stub returning a constant is what hid the first version's regression — it deadlocked two sessions
// started seconds apart and every assertion still passed.
function recordStore(records) {
  return ({ cwd, sinceMs, claimed } = {}) => {
    const free = records
      .filter(r => !claimed.has(r.ref))
      .filter(r => !cwd || (r.cwd || '/p') === cwd)
      .filter(r => sinceMs == null || r.bornMs >= sinceMs)
      .sort((a, b) => a.bornMs - b.bornMs);
    return free[0] ? { ...free[0] } : null;
  };
}

test('a record goes to the session that could have written it, not to the one asked first', () => {
  const now = Date.now();
  const { activeSessions, rekeyed } = setup({
    sessions: [
      ['idle-1', live({ _openedAt: now - 120_000 })],                                    // asked nothing
      ['busy-1', live({ _openedAt: now - 60_000, _firstTurnAt: now - 30_000 })],
    ],
    backend: fakeBackend({
      recordAppearsAt: 'first-turn',
      matchLiveSession: recordStore([{ sessionId: 'codex-real', ref: '/r/1', bornMs: now - 29_000 }]),
    }),
  });

  adopt.updateBackendLiveStates();

  assert.equal(activeSessions.has('idle-1'), true, 'the session with no turn keeps its launch id');
  assert.equal(adopt.liveStoreRef.get('idle-1'), undefined, 'and claims nothing');
  assert.deepEqual(rekeyed, [['busy-1', 'codex-real']], 'the record went to the session that produced it');
});

// The regression the first version of this fix shipped, and the reason the fake above walks a store: it
// gave the grace window to EVERY candidate, which made the younger session a possible writer of the
// older one's record. Two owners meant nobody paired — for the life of both sessions, with the unclaimed
// record then offered to every later session in the project.
test('two sessions started seconds apart each pair with their own record', () => {
  const now = Date.now();
  const { rekeyed } = setup({
    sessions: [
      ['a', live({ _openedAt: now - 68_000 })],
      ['b', live({ _openedAt: now - 60_000 })],   // eight seconds later — inside the grace window
    ],
    backend: fakeBackend({
      matchLiveSession: recordStore([
        { sessionId: 'real-a', ref: '/r/a', bornMs: now - 67_000 },
        { sessionId: 'real-b', ref: '/r/b', bornMs: now - 59_000 },
      ]),
    }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['a', 'real-a'], ['b', 'real-b']], 'each session keeps its own record');
  assert.equal(adopt.liveStoreRef.get('real-a'), '/r/a');
  assert.equal(adopt.liveStoreRef.get('real-b'), '/r/b');
});

test('the same holds for a first-turn backend prompted twice in quick succession', () => {
  const now = Date.now();
  const { rekeyed } = setup({
    sessions: [
      ['a', live({ _openedAt: now - 90_000, _firstTurnAt: now - 63_000 })],
      ['b', live({ _openedAt: now - 80_000, _firstTurnAt: now - 60_000 })],
    ],
    backend: fakeBackend({
      recordAppearsAt: 'first-turn',
      matchLiveSession: recordStore([
        { sessionId: 'real-a', ref: '/r/a', bornMs: now - 62_000 },
        { sessionId: 'real-b', ref: '/r/b', bornMs: now - 59_000 },
      ]),
    }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['a', 'real-a'], ['b', 'real-b']]);
});

test('a record two sessions became able to write in the same moment goes to the one asked first', () => {
  // An exact tie is the one case nothing can decide, and a window never changes — so refusing both would
  // refuse them for the life of the sessions. This keeps the behaviour that predates the module, on
  // purpose, and it is the only place that happens.
  const now = Date.now();
  const at = now - 40_000;
  const { rekeyed } = setup({
    sessions: [
      ['a', live({ _openedAt: now - 60_000, _firstTurnAt: at })],
      ['b', live({ _openedAt: now - 50_000, _firstTurnAt: at })],
    ],
    backend: fakeBackend({
      recordAppearsAt: 'first-turn',
      matchLiveSession: recordStore([{ sessionId: 'codex-real', ref: '/r/1', bornMs: now - 20_000 }]),
    }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['a', 'codex-real']], 'the first asker takes it rather than nobody');
});

test('the record a session may NOT take does not hide the one it may', () => {
  // `matchLiveSession` offers the OLDEST unclaimed record. Without setting the deferred one aside, the
  // younger session would be handed the older session's record on every flush and never reach its own —
  // its record sits behind one it will never be allowed to have.
  const now = Date.now();
  const { rekeyed } = setup({
    sessions: [
      ['old', live({ _openedAt: now - 90_000, _firstTurnAt: now - 80_000 })],
      ['new', live({ _openedAt: now - 70_000, _firstTurnAt: now - 60_000 })],
    ],
    backend: fakeBackend({
      recordAppearsAt: 'first-turn',
      matchLiveSession: recordStore([
        { sessionId: 'real-old', ref: '/r/old', bornMs: now - 79_000 },
        { sessionId: 'real-new', ref: '/r/new', bornMs: now - 59_000 },
      ]),
    }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['old', 'real-old'], ['new', 'real-new']]);
});

test('a template session and a base session share one store, so they see each other', () => {
  // A template runs its base's binary and writes into its base's store, while carrying its own
  // descriptor id. Grouping candidates by id would make the two invisible to each other and leave
  // #527's mis-pairing standing for exactly that pair.
  const now = Date.now();
  const base = fakeBackend({
    recordAppearsAt: 'first-turn',
    matchLiveSession: recordStore([{ sessionId: 'codex-real', ref: '/r/1', bornMs: now - 29_000 }]),
  });
  const template = { ...base, id: 'tpl-1', baseId: 'codex', isProfile: true };
  const { rekeyed } = setup({
    sessions: [
      ['on-template', live({ _openedAt: now - 120_000 })],                                  // asked nothing
      ['on-base', live({ _openedAt: now - 60_000, _firstTurnAt: now - 30_000 })],
    ],
    backend: base,
    backendOf: (id) => (id === 'on-template' ? 'tpl-1' : 'codex'),
    registry: (id) => (id === 'tpl-1' ? template : base),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['on-base', 'codex-real']], 'the record went to the session that produced it');
});

test(`a session in another project is not a candidate for this one's record`, () => {
  // `elsewhere` is OLDER, so if the project filter were missing it would out-rank `here` and `here`
  // would defer. That is what makes this guard something rather than nothing.
  const now = Date.now();
  const { rekeyed } = setup({
    sessions: [
      ['elsewhere', live({ _openedAt: now - 120_000, _firstTurnAt: now - 40_000, projectPath: '/other' })],
      ['here', live({ _openedAt: now - 60_000, _firstTurnAt: now - 29_000 })],
    ],
    backend: fakeBackend({
      recordAppearsAt: 'first-turn',
      matchLiveSession: recordStore([{ sessionId: 'codex-real', ref: '/r/1', bornMs: now - 28_000, cwd: '/p' }]),
    }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['here', 'codex-real']], 'each project is its own question');
});

test('a backend that does not date its record adopts exactly as it did before', () => {
  const now = Date.now();
  const { rekeyed } = setup({
    sessions: [['first', live({ _openedAt: now - 120_000 })], ['second', live({ _openedAt: now - 60_000 })]],
    backend: fakeBackend({ matchLiveSession: () => ({ sessionId: 'codex-real', ref: '/store/rec.jsonl' }) }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(rekeyed, [['first', 'codex-real']], 'no bornMs, no new opinion');
});

// #151: a live session with no store record shows no state at all, forever. Hermes' degraded mode puts it
// there. Say so once — a blank indicator the user cannot explain is worse than a notice.
test('a session with no record is noticed once, not on every flush', () => {
  const session = live({ _openedAt: Date.now() - 60_000 });
  const { sent, noticed } = setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => null }),
  });

  adopt.updateBackendLiveStates();
  adopt.updateBackendLiveStates();
  adopt.updateBackendLiveStates();

  assert.equal(noticed.length, 1, 'once');
  assert.equal(noticed[0][0], 'temp-1');
  assert.match(noticed[0][1], /has not recorded this session/);
  // #460 moved it off the toast channel. It went out as a message that faded in eight seconds while the
  // condition it explains lasts as long as the session — the tab is still blank minutes later.
  assert.equal(sent.filter(([ch]) => ch === 'session-notice').length, 0,
    'not a toast any more — the fact is published as a state');
});

// #460: the record can still turn up (the store watcher fires the moment anything is written). A session
// that pairs late shows its state like any other, so the explanation has to go with the condition —
// otherwise the app keeps saying "no state can be shown" beside a dot that is showing one.
test('a record that turns up later takes the explanation back', () => {
  let ref = null;
  const session = live({ _openedAt: Date.now() - 60_000 });
  const { noticed, cleared } = setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => (ref ? { sessionId: 'temp-1', ref } : null), liveState: () => 'idle' }),
  });

  adopt.updateBackendLiveStates();
  assert.equal(noticed.length, 1, 'said once while there was no record');
  assert.deepEqual(cleared, [], 'and nothing taken back while it is still true');

  ref = '/store/rec.jsonl';                  // the backend finally writes it
  adopt.updateBackendLiveStates();
  assert.deepEqual(cleared, ['temp-1'], 'taken back the moment it pairs');
});

test('a session noticed before adoption has the explanation taken back under BOTH ids', () => {
  // The marker is published under the id the session was running as. Adoption renames it, and the row on
  // screen is drawn for the backend's own id — clear only one and a marker outlives its session.
  let match = null;
  const session = live({ _openedAt: Date.now() - 60_000 });
  const { cleared } = setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => match, liveState: () => 'idle' }),
  });

  adopt.updateBackendLiveStates();          // no record yet → noticed under 'temp-1'
  match = { sessionId: 'codex-real', ref: '/store/rec.jsonl' };
  adopt.updateBackendLiveStates();          // adopted AND paired on the same tick

  assert.deepEqual(cleared.sort(), ['codex-real', 'temp-1']);
});

// #512: a backend that writes its record with the FIRST TURN, not at the spawn (Codex' rollout, agy's
// conversation database). The wiring these pin is the one nothing else covers: `adopt` reads
// `backend.recordAppearsAt` and `session._firstTurnAt`, and both are written somewhere else entirely —
// rename either side and the pure decision keeps passing while the app is back to the bug.
test('a first-turn backend is never noticed while nothing has been asked of it', () => {
  const session = live({ _openedAt: Date.now() - 60 * 60_000 });   // an hour, and still nothing to say
  const { noticed } = setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => null, recordAppearsAt: 'first-turn' }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(noticed, [], 'no turn behind it, so there is nothing to explain yet');
});

test('a first-turn backend is noticed once the turn is old enough', () => {
  const session = live({ _openedAt: Date.now() - 60 * 60_000, _firstTurnAt: Date.now() - 60_000 });
  const { noticed } = setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => null, recordAppearsAt: 'first-turn' }),
  });

  adopt.updateBackendLiveStates();

  assert.equal(noticed.length, 1, 'asked a minute ago and still no record — that is worth saying');
  assert.equal(noticed[0][0], 'temp-1');
});

test('a first-turn backend whose turn is still young says nothing yet', () => {
  const session = live({ _openedAt: Date.now() - 60 * 60_000, _firstTurnAt: Date.now() - 5_000 });
  const { noticed } = setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => null, recordAppearsAt: 'first-turn' }),
  });

  adopt.updateBackendLiveStates();

  assert.deepEqual(noticed, []);
});

test('a ctx without the notice hooks does not throw', () => {
  const session = live({ _openedAt: Date.now() - 60_000 });
  setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => null }),
    noticeHooks: false,
  });

  assert.doesNotThrow(() => adopt.updateBackendLiveStates());
});

test('hasUnclaimedStoreSession stops counting a session it has already spoken up about', () => {
  const session = live({ _openedAt: Date.now() - 60_000 });
  setup({
    sessions: [['temp-1', session]],
    backend: fakeBackend({ matchLiveSession: () => null }),
  });

  assert.equal(adopt.hasUnclaimedStoreSession(), true, 'unpaired: the slow tick must keep running');

  adopt.updateBackendLiveStates();          // notices it
  assert.equal(adopt.hasUnclaimedStoreSession(), false,
    'a session that can never pair would otherwise drive a full store walk every 30s, forever');
});

// --- #395: these backends' busy state has no other source ----------------------------------------
//
// Claude reports through its terminal, so the spawn path echoes there. For a backend that names its own
// sessions this watcher IS the only producer — miss it and the recap in a window of its own works for
// one backend and silently not for the others, which is worse than not working at all.

test('#395: a store-derived busy edge is echoed to the window that renders the session', () => {
  const echo = [];
  const { sent } = setup({
    sessions: [['s1', live({ realSessionId: 's1' })]],
    backend: fakeBackend({ liveRefFor: () => '/store/rec.jsonl', liveState: () => 'busy' }),
    echo,
  });
  adopt.liveStoreRef.set('s1', '/store/rec.jsonl');

  adopt.updateBackendLiveStates();

  assert.deepEqual(sent.filter(([c]) => c === 'cli-busy-state'), [['cli-busy-state', 's1', true]],
    'main still hears it exactly as before');
  assert.deepEqual(echo, [['s1', { kind: 'busy', source: 'store', reason: '' }]]);
});

test('#395: the echo carries no backend id', () => {
  const echo = [];
  setup({
    sessions: [['s1', live({ realSessionId: 's1' })]],
    backend: fakeBackend({ id: 'hermes', liveRefFor: () => '/store/rec.jsonl', liveState: () => 'idle' }),
    echo,
  });
  adopt.liveStoreRef.set('s1', '/store/rec.jsonl');
  adopt.liveBusy.set('s1', true);

  adopt.updateBackendLiveStates();

  assert.deepEqual(echo, [['s1', { kind: 'idle', source: 'store', reason: '' }]],
    'source names the KIND of producer, never which backend — that must not cross into the renderer');
});

// --- #210: the watcher already knows which files changed, so the match need not walk the store -------
//
// `updateBackendLiveStates` is called from the store watcher's flush, which receives the changed
// filename in its own `fs.watch` callback. Passing it through is what spares an unpaired session a full
// readdir of the store on every 600 ms flush (~110 ms at 5000 transcripts). What these pin is the
// TRANSLATION — which of the three answers each caller shape produces — because a backend that gets the
// wrong one either walks when it should not, or never looks where the record actually is.

test('#210: the changed files reach the match, per backend', () => {
  const asked = [];
  setup({
    sessions: [['temp-1', live()]],
    backend: fakeBackend({ matchLiveSession: (q) => { asked.push(q.candidates); return null; } }),
  });

  adopt.updateBackendLiveStates(new Map([['codex', new Set(['/store/2026/07/12/rollout-new.jsonl'])]]));

  assert.deepEqual(asked, [new Set(['/store/2026/07/12/rollout-new.jsonl'])],
    'the file the watcher named is what the correlation looks at');
});

test('#210: a backend whose store did not change is asked with an EMPTY set, not a walk', () => {
  // The whole point. A Pi append must not make an unpaired Codex session re-read the Codex store — and
  // `undefined` here would mean exactly that, because that is how the fallback ticker asks.
  const asked = [];
  setup({
    sessions: [['temp-1', live()]],
    backend: fakeBackend({ matchLiveSession: (q) => { asked.push(q.candidates); return null; } }),
  });

  adopt.updateBackendLiveStates(new Map([['pi', new Set(['/other/store/rec.jsonl'])]]));

  assert.equal(asked.length, 1);
  assert.equal(asked[0] instanceof Set, true);
  assert.equal(asked[0].size, 0, 'nothing of this backend moved, so there is nothing to pair with');
});

test('#210: an event that cannot name its file still asks for the full walk', () => {
  // The db-kind poll watches one file and reports a stat, not a path in a tree. It schedules a `null`,
  // and that has to arrive as "no scope" — the same thing the ticker sends — or a Hermes session that
  // only ever gets polled events would stop being able to pair at all.
  const asked = [];
  setup({
    sessions: [['temp-1', live()]],
    backend: fakeBackend({ matchLiveSession: (q) => { asked.push(q.candidates); return null; } }),
  });

  adopt.updateBackendLiveStates(new Map([['codex', null]]));
  adopt.updateBackendLiveStates();   // and the 30 s ticker, which names nothing at all

  assert.deepEqual(asked, [undefined, undefined], 'both ask the whole store, as this always did');
});

test('#210: a TEMPLATE session is asked with its BASE store\'s candidates', () => {
  // The map is keyed by the backend the watcher watches, and it only watches Axis-B descriptors. A
  // template is Axis-A and forwards its base's store hooks, so looking the candidates up under the
  // template's own id finds nothing — and "nothing" here means "your store did not move", about a store
  // that just did. The session would then pair only on the 30 s ticker instead of the next 600 ms flush.
  const asked = [];
  const base = fakeBackend({ matchLiveSession: (q) => { asked.push(q.candidates); return null; } });
  const template = { ...base, id: 'tpl-1', baseId: 'codex', isProfile: true };
  setup({
    sessions: [['on-template', live()]],
    backend: base,
    backendOf: () => 'tpl-1',
    registry: (id) => (id === 'tpl-1' ? template : base),
  });

  adopt.updateBackendLiveStates(new Map([['codex', new Set(['/store/rollout-new.jsonl'])]]));

  assert.deepEqual(asked, [new Set(['/store/rollout-new.jsonl'])],
    'the template asked under its base id, which is whose store the record is in');
});
