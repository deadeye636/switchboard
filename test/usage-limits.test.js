'use strict';
// #1008: what a session's agent is told about the usage limits, from the reading the app already holds.
const test = require('node:test');
const assert = require('node:assert/strict');
const usageLimits = require('../src/app/usage-limits');
const { createSampler } = require('../src/app/usage-windows');
const sessionContext = require('../src/app/session-context');
const bridge = require('../src/servers/mcp-bridge');
const { run, contextToolsFor } = require('../src/servers/context-tools');
const { withMainProcessUsageCache } = require('../src/backends/usage-cache');

const NOW = Date.parse('2027-01-01T12:00:00.000Z');
const at = (min) => new Date(NOW + min * 60000).toISOString();
const quiet = { info() {}, warn() {}, debug() {} };
const bucket = (over = {}) => ({ key: 'session', label: '5h', cardLabel: 'Current session', percent: 40, tier: 'short', bar: true, reset: '13:00 (UTC)', resetsAt: at(60), windowMinutes: 300, ...over });

function setup({ readers = ['one', 'two'], stored = {}, templates = {} } = {}) {
  const w = { now: NOW, sampler: createSampler(), storedReads: 0 };
  const labels = { one: 'CLI One', two: 'CLI Two' };
  usageLimits.init({
    readers: () => readers.map((id) => ({ id, label: labels[id] })),
    accountOf: (id) => templates[id] || (labels[id] ? id : null),
    isTemplate: (id) => !!templates[id],
    stored: (id) => { w.storedReads++; return stored[id] || null; },
    sampler: w.sampler, now: () => w.now,
  });
  w.record = (reading) => { if (reading.reportsWindows) w.sampler.record(reading, w.now); usageLimits.record(reading); };
  w.ask = async (id = 'one') => JSON.parse((await run('usageLimits', {}, { context: { usageLimits: usageLimits.forBackend(id) } })).content[0].text);
  return w;
}

test('U1, E3: the figures of the app\'s own reading, with age, what is left, the reset and the projection', async () => {
  const w = setup({ readers: ['one'] });
  w.record({ backendId: 'one', live: true, reportsWindows: true, buckets: [bucket(), bucket({ key: 'week', cardLabel: 'Week', percent: 96.4, resetsAt: at(3 * 24 * 60), windowMinutes: 10080 })], quota: { percent: 12, used: 1234, limit: 9999, currency: 'USD' } });
  w.now += 30000;
  const { backends } = await w.ask();
  assert.deepEqual(backends, [{
    backend: 'CLI One', reading: 'asked from the provider', measuredAt: at(0), ageSeconds: 30,
    limits: [
      { name: 'Current session', percentUsed: 40, percentLeft: 60, resetsAt: at(60), resetsInMinutes: 60, windowMinutes: 300, projectedPercentAtReset: 50, reachesLimitAt: 'not before the reset' },
      { name: 'Week', percentUsed: 96, percentLeft: 4, resetsAt: at(3 * 24 * 60), resetsInMinutes: 3 * 24 * 60, windowMinutes: 10080, projectedPercentAtReset: 169, reachesLimitAt: backends[0].limits[1].reachesLimitAt },
    ],
    credits: { percentUsed: 12, percentLeft: 88 }, thisSession: true,
  }]);
  assert.ok(Date.parse(backends[0].limits[1].reachesLimitAt) > w.now);
});

test('U2: the session\'s own backend stands first and is marked; only those whose usage is read are named', async () => {
  const w = setup();
  w.record({ backendId: 'one', live: true, buckets: [bucket()], quota: null });
  w.record({ backendId: 'two', live: true, buckets: [bucket()], quota: null });
  w.record({ backendId: 'off', live: true, buckets: [bucket()], quota: null });
  assert.deepEqual((await w.ask('two')).backends.map((b) => [b.backend, b.thisSession]), [['CLI Two', true], ['CLI One', undefined]]);
});

test('U2: a template asks for its CLI\'s account and is told that it may not be its own; no limits read, no tool', async () => {
  const w = setup({ templates: { tpl: 'one' } });
  const res = await w.ask('tpl');
  assert.equal(res.backends[0].thisSession, true);
  assert.match(res.note, /template/);
  assert.equal((await w.ask('one')).note, undefined);
  assert.equal(usageLimits.forBackend('none'), null);
});

test('U3: no reading, a failed one, an old one and a limit that was reset since are each said as such', async () => {
  const w = setup({ readers: ['one'], stored: {} });
  assert.deepEqual((await w.ask()).backends, [{ backend: 'CLI One', limits: [], note: 'Switchboard has no reading yet.', thisSession: true }]);

  w.record({ backendId: 'one', live: true, _error: true, message: 'Could not fetch usage.' });
  assert.deepEqual((await w.ask()).backends[0], { backend: 'CLI One', limits: [], note: 'Could not fetch usage.', thisSession: true });

  const good = { backendId: 'one', live: true, buckets: [bucket()], quota: null };
  const { response } = withMainProcessUsageCache({ backendId: 'one', live: true, _rateLimited: true }, { usage: good, fetchedAt: at(-20) });
  w.record(response);
  let b = (await w.ask()).backends[0];
  assert.deepEqual([b.ageSeconds, b.note, b.limits[0].percentUsed], [1200, 'Usage API rate limited', 40]);

  w.now += 61 * 60000;
  b = (await w.ask()).backends[0];
  assert.deepEqual([b.limits[0].percentUsed, b.limits[0].percentLeft, b.limits[0].resetsInMinutes], ['unknown', 'unknown', 'unknown']);
  assert.match(b.limits[0].note, /has been reset since/);
});

test('U3: a reading from the CLI\'s last run has the age of that run; before the first poll the stored one answers', async () => {
  const run1 = { backendId: 'one', live: false, observedAt: at(-90), buckets: [bucket({ resetsAt: null, reset: 'Jan 3 at 09:00', windowMinutes: null })], quota: null, limitReachedMessage: 'You reached the limit.' };
  const w = setup({ readers: ['one'], stored: { one: { usage: run1, fetchedAt: at(-1) } } });
  for (const polled of [false, true]) {
    if (polled) w.record(run1);
    const b = (await w.ask()).backends[0];
    assert.deepEqual([b.reading, b.ageSeconds, b.note], ['from the last run of the CLI', 5400, 'When measured: You reached the limit.']);
    assert.deepEqual(b.limits[0], { name: 'Current session', percentUsed: 40, percentLeft: 60, resetsAt: 'unknown', resetsInMinutes: 'unknown', windowMinutes: 'unknown' }, 'an old "09:00" says nothing');
  }
  w.record({ ...run1, observedAt: at(-1) });
  assert.equal((await w.ask()).backends[0].limits[0].resets, 'Jan 3 at 09:00');
  w.record({ ...run1, observedAt: null });
  assert.equal((await w.ask()).backends[0].ageSeconds, 'unknown', 'a run without a time has no age, not the one of the poll');
});

test('E3: an old reading gets no projection, so none ends in the past', async () => {
  const w = setup({ readers: ['one'] });
  const reading = (min) => ({ backendId: 'one', live: false, reportsWindows: true, observedAt: at(min), buckets: [bucket({ percent: 80, resetsAt: at(90) })], quota: null });
  w.record(reading(-90));
  let limit = (await w.ask()).backends[0].limits[0];
  assert.deepEqual([limit.percentLeft, 'projectedPercentAtReset' in limit, 'reachesLimitAt' in limit], [20, false, false]);
  w.record(reading(-1));
  limit = (await w.ask()).backends[0].limits[0];
  assert.ok(Date.parse(limit.reachesLimitAt) > w.now);
});

test('U2: with its own backend switched off the session is told so, and nothing is marked as its own', async () => {
  const w = setup({ readers: ['two'], templates: { tpl: 'one' } });
  w.record({ backendId: 'two', live: true, buckets: [bucket()], quota: null });
  for (const id of ['one', 'tpl']) {
    const res = await w.ask(id);
    assert.deepEqual(res.backends.map((b) => [b.backend, b.thisSession]), [['CLI Two', undefined]]);
    assert.match(res.note, /switched off.*None of the entries is its own/);
  }
});

test('U4: asking again reads nothing but what is held', async () => {
  const w = setup({ readers: ['one'] });
  w.record({ backendId: 'one', live: true, buckets: [bucket()], quota: null });
  for (let i = 0; i < 20; i++) await w.ask();
  assert.equal(w.storedReads, 0);
  // The module has nothing it could ask a provider with.
  const src = require('node:fs').readFileSync(require.resolve('../src/app/usage-limits'), 'utf8');
  assert.deepEqual([...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]), ['./usage-windows']);
  assert.ok(!/\bfetch\s*\(|usage\.fetch/.test(src));
});

test('U5: nothing of a reading but the limits goes out', async () => {
  const w = setup({ readers: ['one'] });
  w.record({
    backendId: 'one', live: true, email: 'SECRET', account: { id: 'SECRET' }, planType: 'SECRET', token: 'SECRET', label: 'SECRET', icon: 'SECRET',
    buckets: [bucket({ owner: 'SECRET', accessToken: 'SECRET' })], quota: { percent: 5, used: 'SECRET', limit: 'SECRET', currency: 'SECRET', orgId: 'SECRET' },
  });
  assert.ok(!JSON.stringify(await w.ask()).includes('SECRET'));
});

test('U6: a session is offered only the tools its backend can answer, and a call to another one is refused', async () => {
  setup();
  const scope = { tag: 't', projectPath: '/p', sessionId: () => 's', getWindow: () => null };
  sessionContext.init({ effectiveSettings: () => ({}), liveContextOf: () => null, storedContextOf: () => null, consent: { forSession: () => ({ release() {} }) }, log: quiet });
  const limits = usageLimits.forBackend('one');
  for (const [more, names] of [
    [{ usageLimits: limits }, ['contextStatus', 'requestCompaction', 'usageLimits']],
    [{ readsContext: false, usageLimits: limits }, ['usageLimits']],
    [{ usageLimits: null }, ['contextStatus', 'requestCompaction']],
  ]) {
    const context = sessionContext.forSession({ ...scope, ...more });
    assert.deepEqual(contextToolsFor(context).map((t) => t.name), names);
    const frames = [];
    const entry = bridge.createHttpEntry({ sessionId: 'lim-1', getWindow: () => null, groups: ['context'], context });
    entry.reply = (frame) => frames.push(JSON.parse(frame));
    const send = async (method, params) => { await bridge.dispatchMessage(entry, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), quiet); await new Promise((r) => setTimeout(r, 5)); return frames.pop().result; };
    assert.deepEqual((await send('tools/list')).tools.map((t) => t.name), names);
    for (const name of ['contextStatus', 'usageLimits']) assert.equal(!(await send('tools/call', { name, arguments: {} })).isError, names.includes(name), name);
    bridge.shutdownMcpServer('lim-1', quiet);
    context.release();
  }
});

test('U6: of the built-in backends each one with the switch can answer at least one of its tools', () => {
  const backends = require('../src/backends');
  const { normalizeAnswer } = require('../src/backends/capabilities');
  for (const b of backends.list().filter((x) => (x.configFields || []).some((f) => f.id === 'contextTools'))) {
    const owner = backends.cliOwnerOf(b);
    const more = b.configFields.find((f) => f.id === 'contextTools').more;
    const reads = normalizeAnswer((b.capabilities || {}).contextFill).state !== 'no';
    assert.ok(reads || owner.usage, b.id);
    assert.equal(/Here only usageLimits is offered/.test(more), !reads, b.id);
    assert.equal(/Here usageLimits is not offered/.test(more), !owner.usage, b.id);
  }
});
