const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RUNNING_INBOX_DEFAULT_MODE,
  getSessionStatus,
  getAttentionInboxItems,
  getNextAttentionInboxItem,
  getStatusCounts,
  getFilteredSessionsByStatus,
  getGridAutoOpenSessionIds,
  stopEndsBackground,
  countBackgroundTasks,
} = require('../src/renderer/session/session-status');

function state(overrides = {}) {
  return {
    activePtyIds: new Set(),
    attentionSessions: new Set(),
    responseReadySessions: new Set(),
    sessionBusyState: new Map(),
    openSessions: new Map(),
    lastActivityTime: new Map(),
    activeSessionId: null,
    ...overrides,
  };
}

test('session status prioritizes needs-attention over other states', () => {
  const session = { sessionId: 's1', modified: '2026-06-12T10:00:00.000Z' };
  const result = getSessionStatus(session, state({
    activePtyIds: new Set(['s1']),
    attentionSessions: new Set(['s1']),
    responseReadySessions: new Set(['s1']),
    sessionBusyState: new Map([['s1', true]]),
  }));

  assert.equal(result.key, 'needs-attention');
  assert.equal(result.label, 'Needs You');
  assert.equal(result.priority, 100);
  assert.equal(result.inInbox, true);
});

test('session status reports unread ready output before running and idle', () => {
  const session = { sessionId: 's1', modified: '2026-06-12T10:00:00.000Z' };
  const result = getSessionStatus(session, state({
    activePtyIds: new Set(['s1']),
    responseReadySessions: new Set(['s1']),
  }));

  assert.equal(result.key, 'response-ready');
  assert.equal(result.label, 'Ready');
  assert.equal(result.priority, 90);
  assert.equal(result.inInbox, true);
});

test('session status distinguishes busy, running, exited, and idle', () => {
  const busy = { sessionId: 'busy', modified: '2026-06-12T10:00:00.000Z' };
  const running = { sessionId: 'running', modified: '2026-06-12T10:00:00.000Z' };
  const exited = { sessionId: 'exited', modified: '2026-06-12T10:00:00.000Z' };
  const idle = { sessionId: 'idle', modified: '2026-06-12T10:00:00.000Z' };
  const runtime = state({
    activePtyIds: new Set(['busy', 'running']),
    sessionBusyState: new Map([['busy', true]]),
    openSessions: new Map([['exited', { closed: true }]]),
  });

  assert.equal(getSessionStatus(busy, runtime).key, 'busy');
  assert.equal(getSessionStatus(running, runtime).key, 'running');
  assert.equal(getSessionStatus(exited, runtime).key, 'exited');
  assert.equal(getSessionStatus(idle, runtime).key, 'idle');
});

test('a session mid-launch reports as running, matching the sidebar promotion (#255)', () => {
  const s = { sessionId: 'launching', modified: '2026-06-12T10:00:00.000Z' };
  // No PTY yet — pendingSessions is a Map keyed by sessionId.
  const runtime = state({ pendingSessions: new Map([['launching', { session: s }]]) });
  assert.equal(getSessionStatus(s, runtime).key, 'running',
    'the row already sorts with the running ones; the indicator must not say Idle');
});

test('a live PTY still outranks a stale pending entry (#255)', () => {
  const s = { sessionId: 's', modified: '2026-06-12T10:00:00.000Z' };
  // Both set: the real states above running still win, and running itself is unambiguous.
  const runtime = state({
    activePtyIds: new Set(['s']),
    pendingSessions: new Map([['s', { session: s }]]),
    sessionBusyState: new Map([['s', true]]),
  });
  assert.equal(getSessionStatus(s, runtime).key, 'busy');
});

test('a session that crashed after launch reads exited, not running forever (#255)', () => {
  const s = { sessionId: 'crashed', modified: '2026-06-12T10:00:00.000Z' };
  // The failure mode: launch succeeded, process died before its jsonl was written, so it lingers in
  // pendingSessions AND is closed. Exited must win — reporting it running would be permanent.
  const runtime = state({
    pendingSessions: new Map([['crashed', { session: s }]]),
    openSessions: new Map([['crashed', { closed: true }]]),
  });
  assert.equal(getSessionStatus(s, runtime).key, 'exited');
});

// #290. The case above has an openSessions entry to say Exited. This one does not — the tab was closed
// after the exit, which is the normal end of a session — and the pending entry is never dropped because
// the backend never wrote a store record for it. That combination reported Running for the life of the
// window, while the terminal toolbar (which reads activePtyIds) said the opposite.
test('a pending session whose PTY has exited stops reading as running (#290)', () => {
  const s = { sessionId: 'ghost', modified: '2026-06-12T10:00:00.000Z' };
  const runtime = state({
    pendingSessions: new Map([['ghost', { session: s }]]),
    launchExitedSessions: new Set(['ghost']),
  });
  assert.equal(getSessionStatus(s, runtime).key, 'idle',
    'no PTY, no open tab, and the process already ran and died — nothing about it is running');
});

test('the exit marker does not suppress a relaunch under the same id (#290)', () => {
  const s = { sessionId: 'ghost', modified: '2026-06-12T10:00:00.000Z' };
  // What the next poll produces: the PTY is back, so the marker is cleared and the live branch answers
  // anyway. Pinned because the marker is keyed by session id and outlives a single process.
  const runtime = state({
    activePtyIds: new Set(['ghost']),
    pendingSessions: new Map([['ghost', { session: s }]]),
    launchExitedSessions: new Set(['ghost']),
  });
  assert.equal(getSessionStatus(s, runtime).key, 'running');
});

test('subagent activity does not change the parent status (#112 overlay)', () => {
  // Subagent work is an overlay (a two-color dot), never a status of its own:
  // with async subagents the parent keeps generating, so it stays "busy".
  const s = { sessionId: 'p', modified: '2026-06-12T10:00:00.000Z' };
  const runtime = state({
    activePtyIds: new Set(['p']),
    sessionBusyState: new Map([['p', true]]),
    subagentActiveSessions: new Set(['p']),
  });
  assert.equal(getSessionStatus(s, runtime).key, 'busy');
});

test('attention inbox orders human-critical sessions first then recent activity', () => {
  const sessions = [
    { sessionId: 'running-old', modified: '2026-06-12T09:00:00.000Z', summary: 'old run' },
    { sessionId: 'ready', modified: '2026-06-12T10:00:00.000Z', summary: 'ready' },
    { sessionId: 'attention', modified: '2026-06-12T08:00:00.000Z', summary: 'blocked' },
    { sessionId: 'idle', modified: '2026-06-12T11:00:00.000Z', summary: 'idle' },
  ];
  const result = getAttentionInboxItems(sessions, state({
    activePtyIds: new Set(['running-old']),
    responseReadySessions: new Set(['ready']),
    attentionSessions: new Set(['attention']),
    // This test is about ORDER, not about which running sessions qualify — say so rather than leaning on
    // whatever the default mode happens to be (#238 changed it).
    runningInboxMode: 'always',
  }));

  assert.deepEqual(result.map(item => item.session.sessionId), ['attention', 'ready', 'running-old']);
});

// --- running-in-inbox modes (configurable) ---
const runSession = { sessionId: 'run', modified: '2026-06-12T10:00:00.000Z' };
function runInbox(overrides) {
  return getAttentionInboxItems([runSession], state({ activePtyIds: new Set(['run']), ...overrides }))
    .map(item => item.session.sessionId);
}

// #238: an unspecified mode used to mean 'always' HERE and 'until-read' in app.js — one question, two
// answers in two layers. Every real caller builds its runtime through attentionInboxRuntimeFields(), so
// the fallback was unreachable in the app; the only way to reach it was a NEW caller that forgot the
// field, and it would then quietly show a different inbox than the setting says.
//
// The trade-off, stated because it is a real one: 'always' fails OPEN (a forgotten field shows more, so
// nothing is missed), 'until-read' fails CONSISTENT (a forgotten field behaves like the setting). Chosen
// consistent — the divergence only ever appears through a caller bug, and silent disagreement is worse
// there than showing the configured behaviour.
test('running-in-inbox: an unspecified mode is the shared default, not a second one', () => {
  assert.equal(RUNNING_INBOX_DEFAULT_MODE, 'until-read', 'and app.js starts from this same constant');
  assert.deepEqual(runInbox({}), [], 'until-read needs a finish stamp, so a never-worked session stays out');
  assert.deepEqual(runInbox({ finishedAt: new Map([['run', 1000]]) }), ['run'],
    'and one that finished is in, exactly as if the mode had been passed');
});

test('running-in-inbox: always shows running regardless of finish stamp', () => {
  assert.deepEqual(runInbox({ runningInboxMode: 'always' }), ['run']);
});

test('running-in-inbox: never hides running entirely', () => {
  assert.deepEqual(runInbox({ runningInboxMode: 'never', finishedAt: new Map([['run', 1000]]), now: 1000 }), []);
});

test('running-in-inbox: until-read needs a finish stamp', () => {
  assert.deepEqual(runInbox({ runningInboxMode: 'until-read' }), [], 'no stamp ⇒ never-worked session stays out');
  assert.deepEqual(runInbox({ runningInboxMode: 'until-read', finishedAt: new Map([['run', 1000]]) }), ['run']);
});

test('running-in-inbox: after-finish surfaces within the window and drops past it', () => {
  const finishedAt = new Map([['run', 1000]]);
  assert.deepEqual(
    runInbox({ runningInboxMode: 'after-finish', runningInboxMinutes: 5, finishedAt, now: 1000 + 2 * 60000 }),
    ['run'], 'within 5 min ⇒ shown');
  assert.deepEqual(
    runInbox({ runningInboxMode: 'after-finish', runningInboxMinutes: 5, finishedAt, now: 1000 + 6 * 60000 }),
    [], 'past 5 min ⇒ hidden');
  assert.deepEqual(
    runInbox({ runningInboxMode: 'after-finish', runningInboxMinutes: 5, now: 1000 }),
    [], 'no stamp ⇒ hidden');
});

test('running-in-inbox: timed uses the same window as after-finish (open-clearing is renderer-side)', () => {
  const finishedAt = new Map([['run', 1000]]);
  assert.deepEqual(
    runInbox({ runningInboxMode: 'timed', runningInboxMinutes: 5, finishedAt, now: 1000 + 2 * 60000 }),
    ['run'], 'within window ⇒ shown');
  assert.deepEqual(
    runInbox({ runningInboxMode: 'timed', runningInboxMinutes: 5, finishedAt, now: 1000 + 6 * 60000 }),
    [], 'past window ⇒ hidden');
  assert.deepEqual(
    runInbox({ runningInboxMode: 'timed', runningInboxMinutes: 5, now: 1000 }),
    [], 'no stamp ⇒ hidden');
});

test('next attention inbox item cycles after the current session', () => {
  const sessions = [
    { sessionId: 'running-old', modified: '2026-06-12T09:00:00.000Z', summary: 'old run' },
    { sessionId: 'ready', modified: '2026-06-12T10:00:00.000Z', summary: 'ready' },
    { sessionId: 'attention', modified: '2026-06-12T08:00:00.000Z', summary: 'blocked' },
  ];
  const runtime = state({
    activePtyIds: new Set(['running-old']),
    responseReadySessions: new Set(['ready']),
    attentionSessions: new Set(['attention']),
  });

  assert.equal(getNextAttentionInboxItem(sessions, runtime, null).session.sessionId, 'attention');
  assert.equal(getNextAttentionInboxItem(sessions, runtime, 'attention').session.sessionId, 'ready');
  assert.equal(getNextAttentionInboxItem(sessions, runtime, 'running-old').session.sessionId, 'attention');
});

test('next attention inbox item returns null when inbox is empty', () => {
  const sessions = [
    { sessionId: 'idle', modified: '2026-06-12T09:00:00.000Z', summary: 'idle' },
  ];

  assert.equal(getNextAttentionInboxItem(sessions, state(), 'idle'), null);
});

test('status counts group busy and running sessions under active', () => {
  const sessions = [
    { sessionId: 'attention', modified: '2026-06-12T08:00:00.000Z' },
    { sessionId: 'ready', modified: '2026-06-12T09:00:00.000Z' },
    { sessionId: 'busy', modified: '2026-06-12T10:00:00.000Z' },
    { sessionId: 'running', modified: '2026-06-12T11:00:00.000Z' },
    { sessionId: 'idle', modified: '2026-06-12T12:00:00.000Z' },
  ];
  const counts = getStatusCounts(sessions, state({
    attentionSessions: new Set(['attention']),
    responseReadySessions: new Set(['ready']),
    activePtyIds: new Set(['busy', 'running']),
    sessionBusyState: new Map([['busy', true]]),
  }));

  assert.deepEqual(counts, {
    all: 5,
    attention: 1,
    ready: 1,
    active: 2,
  });
});

test('status filters return sessions matching the requested grid mode', () => {
  const sessions = [
    { sessionId: 'attention', modified: '2026-06-12T08:00:00.000Z' },
    { sessionId: 'ready', modified: '2026-06-12T09:00:00.000Z' },
    { sessionId: 'busy', modified: '2026-06-12T10:00:00.000Z' },
    { sessionId: 'running', modified: '2026-06-12T11:00:00.000Z' },
    { sessionId: 'idle', modified: '2026-06-12T12:00:00.000Z' },
  ];
  const runtime = state({
    attentionSessions: new Set(['attention']),
    responseReadySessions: new Set(['ready']),
    activePtyIds: new Set(['busy', 'running']),
    sessionBusyState: new Map([['busy', true]]),
  });

  assert.deepEqual(getFilteredSessionsByStatus(sessions, runtime, 'all').map(s => s.sessionId), ['attention', 'ready', 'busy', 'running', 'idle']);
  assert.deepEqual(getFilteredSessionsByStatus(sessions, runtime, 'attention').map(s => s.sessionId), ['attention']);
  assert.deepEqual(getFilteredSessionsByStatus(sessions, runtime, 'ready').map(s => s.sessionId), ['ready']);
  assert.deepEqual(getFilteredSessionsByStatus(sessions, runtime, 'active').map(s => s.sessionId), ['busy', 'running']);
});

test('grid auto-open targets every live PTY that is not already open', () => {
  const runtime = state({
    activePtyIds: new Set(['a', 'b', 'c']),
    openSessions: new Map([
      ['a', { closed: false }],   // already open → skip
      ['c', { closed: true }],    // closed entry → re-open
    ]),
  });

  assert.deepEqual(getGridAutoOpenSessionIds(runtime), ['b', 'c']);
});

test('grid auto-open never surfaces idle/stopped sessions (no live PTY = nothing to open)', () => {
  const runtime = state({
    activePtyIds: new Set(),
    openSessions: new Map([['idle', { closed: false }]]),
  });

  assert.deepEqual(getGridAutoOpenSessionIds(runtime), []);
});

test('grid auto-open opens all running sessions when none are mounted yet', () => {
  const runtime = state({ activePtyIds: new Set(['x', 'y']) });
  assert.deepEqual(getGridAutoOpenSessionIds(runtime), ['x', 'y']);
});

test('grid auto-open tolerates a missing runtime', () => {
  assert.deepEqual(getGridAutoOpenSessionIds(), []);
  assert.deepEqual(getGridAutoOpenSessionIds({}), []);
});

test('tasks are counted by kind, as main counts them', () => {
  assert.deepEqual(countBackgroundTasks([{ kind: 'shell' }, { kind: 'agent' }, { kind: 'shell' }, { kind: 'x' }, null]), { shells: 2, agents: 1, other: 2 });
  assert.deepEqual(countBackgroundTasks(undefined), { shells: 0, agents: 0, other: 0 });
});

test('the Stop question names what ends with the session, and says nothing when nothing does (#937)', () => {
  for (const none of [undefined, null, {}, { shells: 0, agents: 0, other: 0 }]) assert.equal(stopEndsBackground(none), '');
  assert.equal(stopEndsBackground({ shells: 2, agents: 1, other: 0 }), 'What still runs beside the conversation ends as well: 2 shells, 1 agent.');
  assert.equal(stopEndsBackground({ shells: 0, agents: 0, other: 1 }), 'What still runs beside the conversation ends as well: 1 other task.');
  assert.equal(stopEndsBackground({ shells: 1 }, 'win32'), 'What still runs beside the conversation ends as well: 1 shell. A program with a window of its own stays open.');
  assert.equal(stopEndsBackground({}, 'win32'), '');
});
