'use strict';
// #918 T3: the grant check and the ask, against a fake ctx (no Electron, no fs, no real clock).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { createProjectAccess, handleOf, REFUSAL, BUTTONS, ASK_TIMEOUT_MS } = require('../src/app/project-access');

const ROOT = path.join(os.tmpdir(), 'sb-project-access-check-fake');
const p = (name) => path.join(ROOT, name);
const SECRET = Buffer.alloc(32, 9);

// The world: three projects, `src` is the caller's.
function world(opts = {}) {
  const blobs = new Map(); // path -> blob
  const calls = { asks: [], writes: [], infos: [], warns: [] };
  const timers = [];
  const w = {
    blobs, calls, timers,
    ask: 'ask',
    quitting: false,
    usable: true,
    writeOk: true,
    pending: [],          // askUser calls not yet answered: { opts, answer(idx) }
    autoAnswer: null,     // index to answer with at once, or null to hold
  };
  const ctx = {
    secret: Object.prototype.hasOwnProperty.call(opts, 'secret') ? opts.secret : SECRET,
    projectStates: () => new Map(['src', 'alpha', 'beta'].map(n => [p(n), { registered: true }])),
    exists: () => true,
    isForeignNetworkFile: () => false,
    displayNames: () => new Map(),
    getProjectBlob: (owner) => blobs.get(owner) || {},
    mcpAccessAsk: () => w.ask,
    windowUsable: () => w.usable,
    isQuitting: () => w.quitting,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    log: {
      info: (m) => calls.infos.push(m),
      warn: (m) => calls.warns.push(m),
      debug() {},
    },
    writeGrant: async (target, source, flags) => {
      calls.writes.push({ target, source, flags });
      if (w.writeHang) return new Promise(() => {});
      return w.writeOk;
    },
    askUser: (o) => new Promise((resolve) => {
      calls.asks.push(o);
      const entry = { opts: o, answer: (idx) => resolve({ response: idx }) };
      // What Electron does with an aborted box: the cancel response.
      if (!w.ignoreAbort) o.signal.addEventListener('abort', () => resolve({ response: o.cancelId }));
      if (w.autoAnswer !== null) resolve({ response: w.autoAnswer });
      else w.pending.push(entry);
    }),
  };
  w.ctx = ctx;
  w.access = createProjectAccess(ctx);
  w.caller = (extra = {}) => w.access.forCaller({ sourceProjectPath: p('src'), callerTag: 'tag', getWindow: () => ({}), ...extra });
  return w;
}
const tick = () => new Promise(r => setImmediate(r));
const REFUSED = { ok: false, isError: true, text: REFUSAL };
const alpha = () => handleOf(p('alpha'), SECRET);

test('a granted call passes with no question, and a revoke between two calls refuses the second', async () => {
  const w = world();
  w.blobs.set(p('alpha'), { mcpAccess: { read: [p('src')] } });
  const c = w.caller();
  assert.equal((await c.check('read', alpha())).ok, true);
  assert.equal(w.calls.asks.length, 0);
  w.blobs.set(p('alpha'), {});            // revoke, no restart
  w.ask = 'refuse';
  assert.equal((await c.check('read', alpha())).ok, false);
});

test('two spellings of the source directory match one grant entry', async () => {
  const w = world();
  const spelled = p('src') + path.sep;     // trailing separator
  w.blobs.set(p('alpha'), { mcpAccess: { read: [spelled] } });
  const c = w.caller({ sourceProjectPath: p('src') });
  assert.equal((await c.check('read', alpha())).ok, true);
  const upper = process.platform === 'win32' ? p('src').toUpperCase() : p('src');
  w.blobs.set(p('alpha'), { mcpAccess: { read: [upper] } });
  assert.equal((await c.check('read', alpha())).ok, true);
});

test('read and start are separate; Allow always writes only the asked kind', async () => {
  const w = world();
  w.blobs.set(p('alpha'), { mcpAccess: { read: [p('src')] } });
  w.autoAnswer = 1;
  const c = w.caller();
  assert.equal((await c.check('read', alpha())).ok, true);
  assert.equal(w.calls.asks.length, 0, 'a read grant needs no box for read');
  const r = await c.check('start', alpha());
  assert.equal(r.ok, true);
  assert.equal(w.calls.asks.length, 1, 'a read grant does not pass a start check');
  assert.deepEqual(w.calls.writes.map(x => x.flags), [{ start: true }]);
});

test('not granted: the box shows once for two simultaneous calls, which share one answer', async () => {
  const w = world();
  const c = w.caller();
  const a = c.check('read', alpha());
  const b = c.check('read', 'alpha');
  await tick(); await tick();
  assert.equal(w.pending.length, 1);
  assert.deepEqual(w.pending[0].opts.buttons, BUTTONS);
  assert.equal(w.pending[0].opts.cancelId, 2);
  assert.equal(w.pending[0].opts.defaultId, 2);
  w.pending[0].answer(0);
  assert.equal((await a).ok, true);
  assert.equal((await b).ok, true);
  assert.equal(w.calls.asks.length, 1);
});

test('Allow for this session is remembered for the registration only, and writes nothing', async () => {
  const w = world();
  const c = w.caller();
  w.autoAnswer = 0;
  assert.equal((await c.check('read', alpha())).ok, true);
  w.autoAnswer = null;
  assert.equal((await c.check('read', alpha())).ok, true, 'no second box');
  assert.equal(w.calls.asks.length, 1);
  assert.equal(w.calls.writes.length, 0);
  const fresh = w.caller();
  const q = fresh.check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 2, 'a fresh registration asks again');
  w.pending[0].answer(2);
  await q;
});

test('Allow always writes the grant first and proceeds only when the write succeeded', async () => {
  const w = world();
  w.autoAnswer = 1;
  const c = w.caller();
  const ok = await c.check('read', alpha());
  assert.equal(ok.ok, true);
  assert.equal(w.calls.writes.length, 1);
  assert.equal(w.calls.writes[0].target, p('alpha'));
  assert.equal(w.calls.writes[0].source, p('src'));
  const w2 = world();
  w2.autoAnswer = 1;
  w2.writeOk = false;
  const bad = await w2.caller().check('read', handleOf(p('alpha'), SECRET));
  assert.deepEqual(bad, { ok: false, isError: true, text: REFUSAL });
  assert.ok(w2.calls.warns.length >= 1);
});

test('Deny sticks for the registration and a fresh registration asks again', async () => {
  const w = world();
  w.autoAnswer = 2;
  const c = w.caller();
  assert.equal((await c.check('read', alpha())).ok, false);
  assert.equal((await c.check('read', alpha())).ok, false);
  assert.equal(w.calls.asks.length, 1);
  assert.equal(w.calls.writes.length, 0);
  assert.equal((await w.caller().check('read', alpha())).ok, false);
  assert.equal(w.calls.asks.length, 2);
});

test('a timeout closes the box, refuses, remembers nothing, and the next call asks again', async () => {
  const w = world();
  const c = w.caller();
  const first = c.check('read', alpha());
  await tick(); await tick();
  const timer = w.timers.find(t => t.ms === ASK_TIMEOUT_MS);
  assert.ok(timer, 'the 45 s timer is armed through ctx');
  timer.fn();                                // the abort comes back as the cancel response
  assert.deepEqual(await first, REFUSED);
  assert.ok(timer.cleared);
  const second = c.check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 2);
  w.pending[1].answer(0);
  assert.equal((await second).ok, true);
});

test('no usable window, quitting and asking switched off all refuse without a box', async () => {
  const w = world();
  w.usable = false;
  assert.equal((await w.caller().check('read', alpha())).ok, false);
  const none = await w.caller({ getWindow: () => null }).check('read', alpha());
  assert.equal(none.ok, false);
  w.usable = true; w.quitting = true;
  assert.equal((await w.caller().check('read', alpha())).ok, false);
  w.quitting = false; w.ask = 'refuse';
  assert.equal((await w.caller().check('read', alpha())).ok, false);
  assert.equal(w.calls.asks.length, 0);
});

test('the queue holds five; the sixth is refused', async () => {
  const w = world();
  // Six registrations, each its own question (the key includes the registration).
  const calls = [];
  for (let i = 0; i < 6; i++) calls.push(w.caller().check('read', alpha()));
  await tick(); await tick();
  assert.deepEqual(await calls[5], REFUSED);
  assert.equal(w.pending.length, 1, 'one box at a time');
  for (let i = 0; i < 5; i++) {
    await tick(); await tick();
    w.pending[i].answer(0);
  }
  for (let i = 0; i < 5; i++) assert.equal((await calls[i]).ok, true);
});

test('every cause answers the one constant sentence, and the cause stays out of the result', async () => {
  const w = world();
  const results = [];
  results.push(await w.caller().check('read', 'no-such-project'));           // unresolved
  results.push(await w.caller().check('nonsense', alpha()));                 // bad kind
  w.ask = 'refuse';
  results.push(await w.caller().check('read', alpha()));                     // asking off
  w.ask = 'ask'; w.autoAnswer = 2;
  results.push(await w.caller().check('read', alpha()));                     // denied
  w.usable = false;
  results.push(await w.caller().check('start', alpha()));                    // no window
  const noSecret = world({ secret: null });
  results.push(await noSecret.caller().check('read', 'alpha'));              // fail closed
  assert.equal(REFUSAL, 'No access to that project.');
  for (const r of results) assert.deepEqual(r, { ok: false, isError: true, text: REFUSAL });
  assert.ok(w.calls.infos.length >= 4, 'the cause goes to the log');
  assert.ok(w.calls.infos.every(m => !m.includes(ROOT)), 'no path in the log');
});

test('the question names the caller, the target and the kind but no path', async () => {
  const w = world();
  w.autoAnswer = 2;
  await w.caller().check('start', alpha());
  const o = w.calls.asks[0];
  const text = `${o.message} ${o.detail}`;
  assert.match(text, /src/);
  assert.match(text, /alpha/);
  assert.match(text, /review or a task/);
  assert.ok(!text.includes(ROOT));
});

test('the own project needs no grant and no secret; a missing secret refuses every other project', async () => {
  const w = world({ secret: null });
  const c = w.caller();
  assert.equal((await c.check('read')).ok, true);
  assert.equal((await c.check('start', undefined)).ok, true);
  assert.equal((await c.check('read', 'alpha')).ok, false);
  const rows = await c.listProjects();
  assert.deepEqual(rows.map(r => r.own), [true]);
  assert.equal(rows[0].handle, undefined);
  // Same owner named explicitly: a worktree session naming its main project (O11).
  const w2 = world();
  assert.equal((await w2.caller().check('read', 'src')).ok, true);
  assert.equal(w2.calls.asks.length, 0);
});

test('listProjects: own project plus the projects that grant the caller read or start', async () => {
  const w = world();
  w.blobs.set(p('alpha'), { mcpAccess: { read: [p('src')] } });
  w.blobs.set(p('beta'), { mcpAccess: { start: [p('other')] } });
  const rows = await w.caller().listProjects();
  assert.deepEqual(rows.map(r => r.name), ['src', 'alpha']);
  assert.equal(rows[1].handle, alpha());
  assert.deepEqual([rows[1].read, rows[1].start], [true, false]);
  assert.ok(rows.every(r => !JSON.stringify(r).includes(ROOT)));
});

test('release drops the registration\'s answers', async () => {
  const w = world();
  w.autoAnswer = 0;
  const c = w.caller();
  await c.check('read', alpha());
  c.release();
  w.autoAnswer = 2;
  assert.equal((await c.check('read', alpha())).ok, false, 'the answer is gone, and a released registration asks nothing');
  assert.equal(w.calls.asks.length, 1);
});

test('shutdown refuses the waiting questions and closes the box that shows', async () => {
  const w = world();
  const a = w.caller().check('read', alpha());
  const b = w.caller().check('read', alpha());
  await tick(); await tick();
  w.access.shutdown();
  assert.deepEqual(await a, REFUSED);
  assert.deepEqual(await b, REFUSED);
});

// ---- verifier round: release, per-call deadline, re-read at job start, bounded write ----

const deadlines = (w) => w.timers.filter(t => t.ms === ASK_TIMEOUT_MS && !t.cleared);

test('F1 release ends a queued ask without a box', async () => {
  const w = world();
  const c1 = w.caller();
  const c2 = w.caller();
  const a = c1.check('read', alpha());
  const b = c2.check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 1);
  c2.release();
  assert.deepEqual(await b, REFUSED);
  w.pending[0].answer(0);
  assert.equal((await a).ok, true);
  assert.equal(w.calls.asks.length, 1, 'the released registration never got a box');
});

test('F1 release aborts the box on screen: refusal, nothing remembered, nothing written', async () => {
  const w = world();
  const c = w.caller();
  const a = c.check('read', alpha());
  await tick(); await tick();
  c.release();
  assert.equal(w.pending[0].opts.signal.aborted, true);
  assert.deepEqual(await a, REFUSED);
  assert.equal(w.calls.writes.length, 0);
  const q = w.caller().check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 2, 'a fresh registration asks again');
  w.pending[1].answer(2);
  await q;
});

test('F1 a late Allow always after release writes nothing', async () => {
  const w = world();
  w.ignoreAbort = true;               // a box that answers after it was told to close
  const c = w.caller();
  const a = c.check('read', alpha());
  await tick(); await tick();
  c.release();
  w.pending[0].answer(1);
  assert.deepEqual(await a, REFUSED);
  assert.equal(w.calls.writes.length, 0);
});

test('F2 the deadline starts at the call, and a call still queued at it refuses without ever showing a box', async () => {
  const w = world();
  const a = w.caller().check('read', alpha());
  const b = w.caller().check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 1);
  assert.equal(deadlines(w).length, 2, 'the queued call has its timer before its box');
  deadlines(w)[1].fn();
  assert.deepEqual(await b, REFUSED);
  w.pending[0].answer(0);
  assert.equal((await a).ok, true);
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 1, 'the timed-out call never got a box');
});

test('F3 a grant written while the call waited passes it with no box', async () => {
  const w = world();
  const a = w.caller().check('read', alpha());
  const b = w.caller().check('read', alpha());
  await tick(); await tick();
  w.blobs.set(p('alpha'), { mcpAccess: { read: [p('src')] } });
  w.pending[0].answer(2);
  assert.equal((await a).ok, false);
  assert.equal((await b).ok, true);
  assert.equal(w.calls.asks.length, 1);
});

test('F3 switching asking off while the call waited refuses it with no box', async () => {
  const w = world();
  const a = w.caller().check('read', alpha());
  const b = w.caller().check('read', alpha());
  await tick(); await tick();
  w.ask = 'refuse';
  w.pending[0].answer(0);
  assert.equal((await a).ok, true);
  assert.deepEqual(await b, REFUSED);
  assert.equal(w.calls.asks.length, 1);
});

test('F6 a grant write that never returns is bounded by the call deadline and frees the slot', async () => {
  const w = world();
  w.writeHang = true;
  const a = w.caller().check('read', alpha());
  await tick(); await tick();
  w.pending[0].answer(1);
  await tick(); await tick();
  deadlines(w)[0].fn();
  assert.deepEqual(await a, REFUSED);
  w.writeHang = false;
  const b = w.caller().check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 2, 'the next ask is not stuck behind the write');
  w.pending[1].answer(2);
  await b;
});

test('N1 a release while the Allow always write is under way refuses the call', async () => {
  const w = world();
  let finish;
  w.ctx.writeGrant = async (target, source, flags) => {
    w.calls.writes.push({ target, source, flags });
    return new Promise((res) => { finish = res; });
  };
  const c = w.caller();
  const a = c.check('read', alpha());
  await tick(); await tick();
  w.pending[0].answer(1);
  await tick(); await tick();
  assert.equal(w.calls.writes.length, 1);
  c.release();
  finish(true);
  assert.deepEqual(await a, REFUSED);
});

test('N2 a box that ignores the abort cannot hold the queue: the deadline settles the call', async () => {
  const w = world();
  w.ignoreAbort = true;
  const a = w.caller().check('read', alpha());
  await tick(); await tick();
  deadlines(w)[0].fn();
  assert.deepEqual(await a, REFUSED);
  w.ignoreAbort = false;
  const b = w.caller().check('read', alpha());
  await tick(); await tick();
  assert.equal(w.calls.asks.length, 2, 'the next ask gets its box');
  w.pending[1].answer(2);
  await b;
});
