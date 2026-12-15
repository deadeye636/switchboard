'use strict';
// #507 Phase 1 (T5): the project-scoped reader behind the discovery tools. Plain fakes for the cache, the
// meta, the live map and the backends; the real handoffs module over a temp project for the handoff half.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const handoffs = require('../src/app/handoffs');
const { createDiscoveryReader, NO_SUCH_SESSION, NO_SUCH_HANDOFF, UNAVAILABLE } = require('../src/app/discovery-reader');

const log = { info() {}, warn() {}, error() {}, debug() {} };

function tempProject(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function initHandoffs(projectPath) {
  handoffs.init({
    backends: { list: () => [] },
    db: {
      getProjectStates: () => new Map([[projectPath, { registered: true }]]),
      getProjectDisplayNames: () => new Map(),
      readLegacyHandoffs: () => [],
      deleteLegacyHandoff() {},
      dropLegacyHandoffTable: () => true,
    },
    log,
    effectiveSettings: () => ({}),
  });
}

function sessionRow(id, projectPath, extra = {}) {
  return {
    sessionId: id, projectPath, backendId: 'alpha', summary: `title ${id}`, firstPrompt: `first ${id}`,
    modified: '2026-10-01T10:00:00.000Z', messageCount: 4, userMessageCount: 2, ...extra,
  };
}

function backendsFake(digests = {}) {
  const make = (id, hook, cap) => ({ id, label: id.toUpperCase(), capabilities: { turnDigest: cap }, readTurnDigest: hook });
  return {
    get: (id) => ({
      alpha: make('alpha', digests.alpha || (async () => ({ messages: [], partial: false })), 'yes'),
      beta: make('beta', digests.beta, 'yes'),
      gamma: make('gamma', digests.gamma, 'yes'),
      nodigest: make('nodigest', undefined, 'no'),
    })[id] || null,
  };
}

function readerFor(project, { rows, meta = new Map(), live = new Map(), digests, caller = null, extra = {} } = {}) {
  return createDiscoveryReader({
    projectPath: project,
    callerSessionId: caller,
    getCachedSessions: () => rows,
    getSessionMeta: () => meta,
    activeSessions: live,
    backends: backendsFake(digests),
    handoffs,
    isForeignNetworkFile: () => false,
    log,
    ...extra,
  });
}

test('lists the project sessions across backends, newest first, without subagent and archived rows', () => {
  const project = tempProject('sb-disc-');
  const other = tempProject('sb-disc-other-');
  const rows = [
    sessionRow('a', project, { backendId: 'alpha', lastEntryAt: '2026-10-01T10:00:00Z' }),
    sessionRow('b', project, { backendId: 'beta', lastEntryAt: '2026-10-03T10:00:00Z' }),
    sessionRow('c', project, { backendId: 'gamma', lastEntryAt: '2026-10-02T10:00:00Z' }),
    sessionRow('sub', project, { parentSessionId: 'a', agentId: 'x' }),
    sessionRow('old', project),
    sessionRow('foreign', other),
  ];
  const meta = new Map([['old', { archived: 1 }], ['c', { name: 'Named by user' }]]);
  const live = new Map([['b', { exited: false }], ['a', { exited: true }]]);
  const res = readerFor(project, { rows, meta, live, caller: 'b' }).listSessions();
  assert.equal(res.ok, true);
  assert.deepEqual(res.sessions.map((s) => s.id), ['b', 'c', 'a']);
  assert.deepEqual(res.sessions.map((s) => s.backend.id), ['beta', 'gamma', 'alpha']);
  assert.equal(res.sessions[0].backend.label, 'BETA');
  assert.deepEqual(res.sessions.map((s) => s.self), [true, false, false]);
  assert.deepEqual(res.sessions.map((s) => s.state), ['running', 'stopped', 'stopped']);
  assert.equal(res.sessions[1].title, 'Named by user');
  assert.equal(res.sessions[0].turns, 2);
  assert.equal(res.sessions[0].messages, 4);
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

test('the limit is clamped to its maximum', () => {
  const project = tempProject('sb-disc-limit-');
  const rows = Array.from({ length: 130 }, (_, i) => sessionRow(`s${i}`, project, { lastEntryAt: new Date(1e12 + i * 1000).toISOString() }));
  const reader = readerFor(project, { rows });
  assert.equal(reader.listSessions({ limit: 99999 }).sessions.length, 100);
  assert.equal(reader.listSessions({}).sessions.length, 25);
  assert.equal(reader.listSessions({ limit: 3 }).sessions.length, 3);
  fs.rmSync(project, { recursive: true, force: true });
});

test('a session of another project and an unknown id answer byte-identically', async () => {
  const project = tempProject('sb-disc-scope-');
  const other = tempProject('sb-disc-scope-other-');
  const rows = [sessionRow('mine', project), sessionRow('theirs', other)];
  const reader = readerFor(project, { rows });
  const foreign = await reader.readSession({ sessionId: 'theirs' });
  const missing = await reader.readSession({ sessionId: 'does-not-exist' });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error, NO_SUCH_SESSION);
  assert.equal(JSON.stringify(foreign), JSON.stringify(missing));
  assert.equal((await reader.readSession({ sessionId: 'mine' })).ok, true);
  // The same for an archived row and a subagent row: absent from the listing, absent from the answer.
  const hidden = readerFor(project, { rows: [sessionRow('arch', project), sessionRow('sub', project, { parentSessionId: 'x' })], meta: new Map([['arch', { archived: 1 }]]) });
  assert.equal(JSON.stringify(await hidden.readSession({ sessionId: 'arch' })), JSON.stringify(missing));
  assert.equal(JSON.stringify(await hidden.readSession({ sessionId: 'sub' })), JSON.stringify(missing));
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

test('a worktree that belongs to the project is still not the project (spec 35 O4, kept strict for task worktrees by #805)', async () => {
  const wtPath = require('../src/shared/worktree-path');
  const project = tempProject('sb-disc-o4-');
  const worktree = tempProject('sb-disc-o4-wt-');
  // The worktree resolves to the project for settings, as an app-owned task checkout does once it is created.
  wtPath.setKnownWorktrees([{ path: worktree, parentPath: project, repoPath: project }]);
  try {
    assert.equal(wtPath.settingsOwnerPath(worktree), project);
    const reader = readerFor(project, { rows: [sessionRow('mine', project), sessionRow('task', worktree)] });
    const listed = await reader.listSessions({});
    assert.deepEqual(listed.sessions.map(s => s.id), ['mine']);
    assert.equal((await reader.readSession({ sessionId: 'task' })).error, NO_SUCH_SESSION);
  } finally {
    wtPath.setKnownWorktrees([]);
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('a reader without a project answers an error and lists nothing', async () => {
  const reader = createDiscoveryReader({ projectPath: '', getCachedSessions: () => [sessionRow('a', '/x')], getSessionMeta: () => new Map(), log });
  assert.equal(reader.listSessions().ok, false);
  assert.equal((await reader.readSession({ sessionId: 'a' })).ok, false);
  assert.equal(reader.listHandoffs().ok, false);
  assert.equal(reader.readHandoff({ id: 'a.md' }).ok, false);
});

test('readSession feeds the backend digest through the turn builder with the caps and surfaces partial and omitted', async () => {
  const project = tempProject('sb-disc-read-');
  const seen = [];
  const messages = [];
  for (let i = 1; i <= 5; i++) {
    messages.push({ role: 'user', text: `question ${i} ` + 'q'.repeat(100), at: `2026-10-0${i}T00:00:00Z` });
    messages.push({ role: 'assistant', text: `answer ${i}`, tools: ['Read'] });
  }
  const digests = { alpha: async (row, opts) => { seen.push({ row, opts }); return { messages, partial: true }; } };
  const reader = readerFor(project, { rows: [sessionRow('s1', project)], digests });
  const res = await reader.readSession({ sessionId: 's1', turns: 2, maxCharsPerTurn: 40 });
  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.equal(res.session.id, 's1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].row.sessionId, 's1');
  assert.ok(seen[0].opts.maxMessages >= 2 && seen[0].opts.maxMessages <= 400);
  assert.ok(seen[0].opts.signal, 'a timeout signal is passed');
  assert.equal(res.returned, 2);
  assert.equal(res.turns.length, 2);
  assert.equal(res.omitted, 3);
  assert.equal(res.partial, true);
  assert.ok(res.note);
  assert.ok(res.turns.every((t) => t.user.length <= 80), 'each turn text is cut');
  assert.deepEqual(res.turns[1].tools, { Read: 1 });
  // A whole, uncut session says so.
  const whole = readerFor(project, { rows: [sessionRow('s1', project)], digests: { alpha: async () => ({ messages: messages.slice(0, 2), partial: false }) } });
  const wholeRes = await whole.readSession({ sessionId: 's1' });
  assert.equal(wholeRes.partial, false);
  assert.equal(wholeRes.omitted, 0);
  assert.equal(wholeRes.note, undefined);
  fs.rmSync(project, { recursive: true, force: true });
});

test('a backend that declines or whose capability is no answers an honest no-view result', async () => {
  const project = tempProject('sb-disc-no-');
  const rows = [sessionRow('d', project, { backendId: 'nodigest' }), sessionRow('n', project, { backendId: 'beta' }), sessionRow('t', project, { backendId: 'gamma' })];
  const digests = { beta: async () => null, gamma: async () => { throw new Error('boom'); } };
  const reader = readerFor(project, { rows, digests });
  for (const id of ['d', 'n', 't']) {
    const res = await reader.readSession({ sessionId: id });
    assert.equal(res.ok, true, id);
    assert.equal(res.available, false, id);
    assert.ok(res.reason, id);
    assert.equal(res.session.id, id);
    assert.equal(res.turns, undefined);
  }
  fs.rmSync(project, { recursive: true, force: true });
});

test('handoffs are listed from a fresh derivation, newest first, with ids relative to the project', () => {
  const project = tempProject('sb-disc-ho-');
  initHandoffs(project);
  handoffs.saveHandoff({ projectPath: project, label: 'First packet', content: 'one', backendId: 'codex' });
  const reader = readerFor(project, { rows: [] });
  const first = reader.listHandoffs();
  assert.equal(first.ok, true);
  assert.equal(first.handoffs.length, 1);
  assert.match(first.handoffs[0].id, /^\.handoffs\/.+\.md$/);
  assert.equal(first.handoffs[0].title, 'First packet');
  assert.equal(first.handoffs[0].backend, 'codex');
  assert.ok(first.handoffs[0].bytes > 0);
  assert.equal(first.handoffs[0].content, undefined, 'the list carries no text');
  // A file that appears later is in the next listing: nothing is cached.
  fs.writeFileSync(path.join(project, '.handoffs', 'second.md'), '# Second\n\nbody');
  assert.equal(reader.listHandoffs().handoffs.length, 2);
  fs.rmSync(project, { recursive: true, force: true });
});

test('readHandoff refuses every id that is not in the project listing, and reads nothing', () => {
  const project = tempProject('sb-disc-hoid-');
  const outside = tempProject('sb-disc-hoid-out-');
  fs.writeFileSync(path.join(outside, 'secret.md'), '# secret');
  initHandoffs(project);
  handoffs.saveHandoff({ projectPath: project, label: 'Real', content: 'body' });
  fs.writeFileSync(path.join(project, '.handoffs', 'note.txt'), 'not markdown');
  let linked = false;
  try { fs.symlinkSync(path.join(outside, 'secret.md'), path.join(project, '.handoffs', 'link.md')); linked = true; } catch { /* no symlink right on this machine */ }

  const foreignCalls = [];
  const reader = readerFor(project, { rows: [], extra: { isForeignNetworkFile: (p) => { foreignCalls.push(p); return false; } } });
  const bad = [
    '../x.md', '.handoffs/../../x.md', path.join(outside, 'secret.md'), '/etc/passwd.md', 'C:\\x\\y.md', 'C:/x/y.md',
    '.handoffs\\real.md', '\\\\host\\share\\a.md', '//host/share/a.md', '.handoffs/note.txt', '.handoffs/missing.md', '', null, undefined, 42,
  ];
  if (linked) bad.push('.handoffs/link.md');
  for (const id of bad) {
    const res = reader.readHandoff({ id });
    assert.equal(res.ok, false, String(id));
    assert.equal(res.error, NO_SUCH_HANDOFF, String(id));
    assert.equal(res.text, undefined);
  }
  // The real one still reads.
  const id = reader.listHandoffs().handoffs.find((h) => h.title === 'Real').id;
  assert.equal(reader.readHandoff({ id }).ok, true);
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test('a network path is refused before the guard or the listing is asked', () => {
  const project = tempProject('sb-disc-net-');
  const calls = [];
  const spy = { getHandoffs: () => { calls.push('list'); return []; }, isAllowedHandoffPath: () => { calls.push('allowed'); return 'x'; } };
  const reader = createDiscoveryReader({
    projectPath: project, handoffs: spy, isForeignNetworkFile: () => true, log,
  });
  const res = reader.readHandoff({ id: '.handoffs/a.md' });
  assert.equal(res.ok, false);
  assert.equal(res.error, NO_SUCH_HANDOFF);
  assert.deepEqual(calls, []);
  fs.rmSync(project, { recursive: true, force: true });
});

test('a handoff above maxChars returns a slice with more, and the next offset returns the rest', () => {
  const project = tempProject('sb-disc-slice-');
  initHandoffs(project);
  const body = 'x'.repeat(40000) + '😀end';
  handoffs.saveHandoff({ projectPath: project, label: 'Big', content: body });
  const reader = readerFor(project, { rows: [] });
  const id = reader.listHandoffs().handoffs[0].id;
  const a = reader.readHandoff({ id, maxChars: 99999 });
  assert.equal(a.ok, true);
  assert.equal(a.returned, 32000, 'clamped to the maximum');
  assert.equal(a.offset, 0);
  assert.equal(a.more, true);
  assert.equal(a.text.length, 32000);
  const b = reader.readHandoff({ id, offset: a.returned, maxChars: 32000 });
  assert.equal(b.more, false);
  assert.equal(b.offset, 32000);
  assert.equal(a.returned + b.returned, a.total);
  assert.ok(b.text.endsWith('😀end\n'));
  assert.ok(!b.text.includes('\uFFFD'), 'no code point is split');
  assert.equal(reader.readHandoff({ id }).returned, 16000, 'the default slice');
  assert.equal(reader.readHandoff({ id, offset: 10 ** 9 }).returned, 0);
  fs.rmSync(project, { recursive: true, force: true });
});

test('a reader missing from the deps logs and answers an error, never an empty list', async () => {
  const project = tempProject('sb-disc-missing-');
  const errors = [];
  const quiet = { ...log, error: (m) => errors.push(m) };
  const reader = createDiscoveryReader({ projectPath: project, log: quiet });
  for (const res of [reader.listSessions(), await reader.readSession({ sessionId: 'a' }), reader.listHandoffs(), reader.readHandoff({ id: 'a.md' })]) {
    assert.equal(res.ok, false);
    assert.equal(res.error, UNAVAILABLE);
    assert.equal(res.sessions, undefined);
    assert.equal(res.handoffs, undefined);
  }
  assert.equal(errors.length, 4);
  // A reader that throws is an error too, and it is logged.
  const warns = [];
  const throwing = createDiscoveryReader({
    projectPath: project, getCachedSessions: () => { throw new Error('db gone'); }, getSessionMeta: () => new Map(), log: { ...log, warn: (m) => warns.push(m) },
  });
  assert.equal(throwing.listSessions().error, UNAVAILABLE);
  assert.equal(warns.length, 1);
  fs.rmSync(project, { recursive: true, force: true });
});

test('the module is db-free and electron-free, and names no backend', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'discovery-reader.js'), 'utf8');
  assert.ok(!/require\(['"]electron['"]\)/.test(src));
  assert.ok(!/require\(['"][^'"]*db\/db['"]\)/.test(src));
  assert.ok(!/['"](claude|codex|pi|hermes|agy)['"]/.test(src));
});

// ── #918 T5: a call naming another project ───────────────────────────────────

const REFUSAL_TEXT = 'No access to that project.';

function fakeAccess(grants, calls = []) {
  return {
    check: async (kind, ref) => {
      calls.push([kind, ref]);
      const g = grants[ref];
      return g && g[kind] === true ? { ok: true, path: g.path, name: g.name, owner: g.path } : { ok: false, isError: true, text: REFUSAL_TEXT };
    },
    listProjects: async () => [
      { name: 'Mine', own: true, read: true, start: true }, // no handle: a refused source
      { handle: 'p-aaaaaaaaaaaa', name: 'Other', own: false, read: true, start: false },
      { handle: 'p-bbbbbbbbbbbb', name: 'Starter', own: false, read: false, start: true },
    ],
  };
}

test('#918: a granted read answers the target project, not the caller, and self is false', async () => {
  const mine = tempProject('sbd-mine-');
  const other = tempProject('sbd-other-');
  const rows = [sessionRow('mine-1', mine), sessionRow('other-1', other)];
  const calls = [];
  const r = readerFor(mine, { rows, caller: 'mine-1', extra: { access: fakeAccess({ other: { read: true, path: other, name: 'Other' } }, calls) } });
  const own = r.listSessions({});
  assert.deepEqual(own.sessions.map((s) => s.id), ['mine-1']);
  assert.equal(own.sessions[0].self, true);
  const viaTarget = await r.listSessions({ project: 'other' });
  assert.deepEqual(viaTarget.sessions.map((s) => s.id), ['other-1']);
  assert.equal(viaTarget.sessions[0].self, false);
  assert.deepEqual(calls, [['read', 'other']]);
  // the caller's own session id with the target's project is the "no such session" sentence
  const miss = await r.readSession({ project: 'other', sessionId: 'mine-1' });
  assert.deepEqual(miss, { ok: false, error: NO_SUCH_SESSION });
});

test('#918: no grant, a start-only grant, or no access object give the one refusal sentence and read nothing', async () => {
  const mine = tempProject('sbd-mine-');
  const other = tempProject('sbd-other-');
  const counts = { sessions: 0, handoffs: 0 };
  const spy = {
    getHandoffs: () => { counts.handoffs += 1; return []; },
    isAllowedHandoffPath: () => { counts.handoffs += 1; return true; },
  };
  const rows = () => { counts.sessions += 1; return [sessionRow('x', other)]; };
  const make = (access) => createDiscoveryReader({
    projectPath: mine, getCachedSessions: rows, getSessionMeta: () => new Map(), handoffs: spy, isForeignNetworkFile: () => false, access, log,
  });
  const refusal = { ok: false, error: REFUSAL_TEXT };
  // refused WITH an access object: no grant at all, and a start-only grant (read false)
  const withAccess = make(fakeAccess({ start: { start: true, read: false, path: other, name: 'Other' } }));
  for (const project of ['nope', 'start']) {
    assert.deepEqual(await withAccess.listSessions({ project }), refusal);
    assert.deepEqual(await withAccess.readSession({ project, sessionId: 'x' }), refusal);
    assert.deepEqual(await withAccess.listHandoffs({ project }), refusal);
    assert.deepEqual(await withAccess.readHandoff({ project, id: 'a.md' }), refusal);
  }
  // no access object at all
  assert.deepEqual(await make(undefined).listSessions({ project: 'anything' }), refusal);
  assert.equal(counts.sessions, 0);
  assert.equal(counts.handoffs, 0);
  // an empty project is "omitted": the old path
  assert.equal(make(undefined).listSessions({ project: '  ' }).ok, true);
  assert.equal(counts.sessions, 1);
});

test('#918: a handoff id escaping the target root is refused, and the target path is what the handoff reader is asked', async () => {
  const mine = tempProject('sbd-mine-');
  const other = tempProject('sbd-other-');
  initHandoffs(other);
  const asked = [];
  const spy = {
    getHandoffs: (p) => { asked.push(['get', p]); return []; },
    isAllowedHandoffPath: (f, p) => { asked.push(['allowed', p]); return false; },
  };
  const netSeen = [];
  const r = readerFor(mine, { rows: [], extra: { handoffs: spy, isForeignNetworkFile: (p) => { netSeen.push(p); return false; }, access: fakeAccess({ other: { read: true, path: other, name: 'Other' } }) } });
  assert.deepEqual(await r.readHandoff({ project: 'other', id: '../escape.md' }), { ok: false, error: NO_SUCH_HANDOFF });
  await r.readHandoff({ project: 'other', id: 'docs/a.md' });
  assert.ok(asked.every(([, p]) => p === other));
  assert.ok(netSeen.length && netSeen.every((p) => p.startsWith(other)));
});

test('#918: listProjects maps rows to { id, name, self, access }, tolerates a missing handle and shows no path', async () => {
  const mine = tempProject('sbd-mine-');
  const r = readerFor(mine, { rows: [], extra: { access: fakeAccess({}) } });
  const res = await r.listProjects();
  assert.deepEqual(res, {
    ok: true,
    projects: [
      { name: 'Mine', self: true, access: ['read', 'start'] },
      { id: 'p-aaaaaaaaaaaa', name: 'Other', self: false, access: ['read'] },
      { id: 'p-bbbbbbbbbbbb', name: 'Starter', self: false, access: ['start'] },
    ],
  });
  assert.ok(!JSON.stringify(res).includes(mine));
  // no access object (access off): the own project only, without an id
  const off = await readerFor(mine, { rows: [] }).listProjects();
  assert.deepEqual(off, { ok: true, projects: [{ name: path.basename(mine), self: true, access: ['read', 'start'] }] });
  assert.ok(!JSON.stringify(off).includes(mine));
});
