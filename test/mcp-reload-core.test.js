'use strict';
// The core of the live MCP reload (src/app/mcp-reload.js, spec 50, plan 910 T3) over a fake session handle and fake answers.
const test = require('node:test');
const assert = require('node:assert/strict');

const reload = require('../src/app/mcp-reload');

const row = (name, extra = {}) => ({ name, transport: 'http', url: `https://example.invalid/${name}`, headers: { Authorization: 'Bearer SECRET-TOKEN' }, ...extra });

const CLAUDE_LIKE = { manual: true, auto: 'apply', when: 'any', removes: 'dynamic-only' };
const CODEX_LIKE = { manual: true, auto: 'notice', when: 'any', removes: 'dynamic-only' };
const PI_LIKE = { manual: true, auto: 'apply', when: 'idle', removes: 'all' };

function setup({ answer = CLAUDE_LIKE, launch = [row('a')], tag = 't1', reply = { ok: true }, launchRows } = {}) {
  let desired = launch;
  let settled = true;
  let id = 's1';
  const requests = [];
  const notices = [];
  const logs = [];
  const handle = {
    tag, backendId: 'fake', projectPath: '/p', sessionId: () => id, settled: () => settled,
    notice: (level, text) => notices.push({ level, text }),
    reloadMcp: async (plan) => { requests.push(plan); return typeof reply === 'function' ? reply(plan) : reply; },
    ...(launchRows !== undefined ? { launchRows: () => launchRows } : {}),
  };
  const sink = (level) => (m) => logs.push(`${level} ${m}`);
  reload.init({
    capabilityOf: () => answer,
    desiredRows: () => desired,
    settingsOwnerOf: (p) => p,
    log: { debug: sink('debug'), info: sink('info'), warn: sink('warn') },
  });
  reload.track({ edge: 'start', handle });
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    handle, requests, notices, logs, flush,
    setDesired: (rows) => { desired = rows; },
    setSettled: (v) => { settled = v; },
    setId: (v) => { id = v; },
    edge: (e, quiet = false) => reload.track({ edge: e, handle, quiet }),
  };
}

test.afterEach(() => reload.stop());

test('a change during a turn applies once at the idle edge, with one notice that says after the turn', async () => {
  const s = setup();
  s.edge('busy');
  s.setSettled(false);
  s.setDesired([row('a'), row('b')]);
  assert.equal(reload.noteSettingsChanged('/p'), 1);
  await s.flush();
  assert.equal(s.requests.length, 0);
  s.setSettled(true);
  s.edge('idle');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].rows.map((r) => r.name), ['b']); // 'a' was given at launch: not the backend's to resend
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0].level, 'info');
  assert.match(s.notices[0].text, /reloaded after the turn: added b\./);
});

test('a change while the session is quiet applies at once and does not say after the turn', async () => {
  const s = setup();
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.doesNotMatch(s.notices[0].text, /after the turn/);
});

test('several changes during one turn give one reload and one notice', async () => {
  const s = setup();
  s.setSettled(false);
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  s.setDesired([row('a'), row('b'), row('c')]);
  reload.noteSettingsChanged('/p');
  s.setSettled(true);
  s.edge('idle');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0].text, /added b, c/);
});

test('a change undone before the idle edge reloads nothing and says nothing', async () => {
  const s = setup();
  s.setSettled(false);
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  s.setDesired([row('a')]);
  s.setSettled(true);
  s.edge('idle');
  await s.flush();
  assert.equal(s.requests.length, 0);
  assert.equal(s.notices.length, 0);
});

test('a held change goes out on the quiet idle edge that ends a warm turn, not while the action is open', async () => {
  const s = setup();
  s.setSettled(false); // a maintenance action is open: settled() refuses
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  s.edge('busy', true);
  s.edge('idle', true); // the action's own end, but the gate still says it is open
  await s.flush();
  assert.equal(s.requests.length, 0);
  s.setSettled(true); // the real sequence: the edge arrives with the action already closed
  s.edge('idle', true);
  await s.flush();
  assert.equal(s.requests.length, 1);
  s.edge('maintenance-ended');
  await s.flush();
  assert.equal(s.requests.length, 1);
});

test('a manual reload held to the idle edge keeps its force: it reloads with no difference between the lists', async () => {
  const s = setup({ answer: PI_LIKE });
  s.setSettled(false);
  assert.deepEqual(await reload.requestReload('s1', { reason: 'manual' }), { ok: true, held: true });
  s.setSettled(true);
  s.edge('idle');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].rows.map((r) => r.name), ['a']);
  assert.match(s.notices[0].text, /reloaded after the turn./);
});

test('a manual reload queued behind one in flight still reloads once that one is done', async () => {
  let release;
  let first = true;
  const s = setup({ reply: () => (first ? (first = false, new Promise((r) => { release = r; })) : { ok: true }) });
  const one = reload.requestReload('s1', { reason: 'manual' });
  await s.flush();
  const two = await reload.requestReload('s1', { reason: 'manual' });
  assert.deepEqual(two, { ok: true, queued: true });
  release({ ok: true });
  await one;
  await s.flush();
  assert.equal(s.requests.length, 2);
});

test('a change that arrives while a reload runs goes out when that reload ends, not after the next turn', async () => {
  let release;
  let first = true;
  const s = setup({ reply: () => (first ? (first = false, new Promise((r) => { release = r; })) : { ok: true }) });
  const one = reload.requestReload('s1', { reason: 'manual' });
  await s.flush();
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 1);
  release({ ok: true });
  await one;
  await s.flush();
  assert.equal(s.requests.length, 2);
  assert.ok(s.requests[1].rows.some((r) => r.name === 'b'));
});

test('the baseline is what the launch gave, so an edit between the launch and the start edge is a change', async () => {
  reload.init({ capabilityOf: () => CLAUDE_LIKE, desiredRows: () => [row('a'), row('b')], settingsOwnerOf: (p) => p, log: { debug() {}, info() {}, warn() {} } });
  const requests = [];
  const handle = {
    tag: 't9', backendId: 'fake', projectPath: '/p', sessionId: () => 's9', settled: () => true, notice() {},
    reloadMcp: async (plan) => { requests.push(plan); return { ok: true }; }, launchRows: () => [row('a')],
  };
  reload.track({ edge: 'start', handle });
  reload.noteSettingsChanged('/p');
  await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].rows.map((r) => r.name), ['b']);
});

test('a launch-given server dropped or changed is a restart notice, said once, and stays out of the request', async () => {
  const s = setup({ launch: [row('a'), row('b')] });
  s.setDesired([row('b', { url: 'https://example.invalid/other' }), row('c')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].rows.map((r) => r.name), ['c']);
  assert.match(s.notices[0].text, /added c\. Restart the session to apply: a, b\./);
  // The same difference again says nothing new.
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.equal(s.notices.length, 1);
});

test('a server added by a reload can be dropped by the next one', async () => {
  const s = setup();
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  s.setDesired([row('a')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 2);
  assert.deepEqual(s.requests[1].rows, []);
  assert.deepEqual(s.requests[1].previous.map((r) => r.name), ['b']);
  assert.match(s.notices[1].text, /dropped b/);
});

test('a backend that only gives a notice gets the notice for every change and no reload request', async () => {
  const s = setup({ answer: CODEX_LIKE });
  s.setDesired([row('a', { url: 'https://example.invalid/x' }), row('n')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 0);
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0].text, 'The MCP server list changed. Restart the session to apply: n, a.');
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.notices.length, 1);
});

test('a notice-only backend is told for a change when the launch gave it nothing', async () => {
  const s = setup({ answer: CODEX_LIKE, launch: [] });
  s.setDesired([row('n')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 0);
  assert.match(s.notices[0].text, /Restart the session to apply: n\./);
});

test('a manual reload on a notice-only backend sends the request with no rows', async () => {
  const s = setup({ answer: CODEX_LIKE });
  const res = await reload.requestReload('s1', { reason: 'manual' });
  assert.equal(res.ok, true);
  assert.deepEqual(s.requests, [{ rows: null, previous: null, manual: true }]);
});

test('an idle-only backend holds a manual reload to the idle edge, and an automatic one as well', async () => {
  const s = setup({ answer: PI_LIKE });
  s.setSettled(false);
  const held = await reload.requestReload('s1', { reason: 'manual' });
  assert.deepEqual(held, { ok: true, held: true });
  assert.equal(s.requests.length, 0);
  s.setDesired([row('a'), row('b')]);
  s.setSettled(true);
  s.edge('idle');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].rows.map((r) => r.name), ['a', 'b']); // removes: 'all' → the whole list
  assert.match(s.notices[0].text, /after the turn/);
});

test('a backend that answers any-time takes a manual reload mid-turn, even with no difference', async () => {
  const s = setup();
  s.setSettled(false);
  const res = await reload.requestReload('s1', { reason: 'manual' });
  assert.equal(res.ok, true);
  assert.equal(s.requests.length, 1);
});

test('a backend that declines is refused, one with auto none takes no automatic change', async () => {
  let s = setup({ answer: null });
  assert.equal((await reload.requestReload('s1')).ok, false);
  s = setup({ answer: { manual: true, auto: 'none', when: 'any', removes: 'none' } });
  s.setDesired([row('a'), row('b')]);
  assert.equal(reload.noteSettingsChanged('/p'), 0);
  assert.equal((await reload.requestReload('s1', { reason: 'manual' })).ok, true);
});

test('a failing reload gives one warning notice and keeps the baseline, so the next change retries', async () => {
  const s = setup({ reply: { ok: false, error: 'The session did not answer.' } });
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0].level, 'warning');
  assert.match(s.notices[0].text, /not reloaded: The session did not answer\./);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 2);
});

test('a throwing backend is a warning notice too', async () => {
  const s = setup({ reply: () => { throw new Error('boom with SECRET-TOKEN'); } });
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.notices[0].level, 'warning');
  assert.doesNotMatch(s.notices[0].text, /boom/);
});

test('a session that exits is forgotten, and a re-key keeps the record', async () => {
  const s = setup();
  s.setId('s2');
  s.edge('rekey');
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.equal((await reload.requestReload('s2', { reason: 'manual' })).ok, true);
  s.edge('exit');
  assert.equal(reload.noteSettingsChanged('/p'), 0);
  assert.equal((await reload.requestReload('s2')).ok, false);
});

test('only the sessions of the changed project are reached', async () => {
  const s = setup();
  s.setDesired([row('a'), row('b')]);
  assert.equal(reload.noteSettingsChanged('/other'), 0);
  await s.flush();
  assert.equal(s.requests.length, 0);
});

test('stop() ends an answer still on its way: nothing is shown after it', async () => {
  let release;
  const s = setup({ reply: () => new Promise((r) => { release = r; }) });
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  reload.stop();
  release({ ok: true });
  await s.flush();
  assert.equal(s.notices.length, 0);
});

test('an unreadable project list is no change: no reload, no notice, nothing dropped', async () => {
  const s = setup();
  s.setDesired(null);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 0);
  assert.equal(s.notices.length, 0);
  assert.ok(s.logs.some((l) => l.startsWith('debug ') && /not readable/.test(l)));
  // Readable again with the same list: still nothing to say.
  s.setDesired([row('a')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 0);
});

test('no row content reaches a log line or a notice', async () => {
  const s = setup({ launch: [row('a'), row('b')] });
  s.setDesired([row('b', { url: 'https://example.invalid/changed' }), row('c')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  const all = [...s.logs, ...s.notices.map((n) => n.text)].join('\n');
  assert.doesNotMatch(all, /SECRET-TOKEN|example\.invalid|Authorization/);
  assert.ok(s.logs.some((l) => l.startsWith('info ')));
});

test('a changed dynamic server is named in the notice as changed', async () => {
  const s = setup();
  s.setDesired([row('a'), row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  s.setDesired([row('a'), row('b', { url: 'https://example.invalid/b2' })]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.deepEqual(s.requests[1].rows.map((r) => r.name), ['b']);
  assert.match(s.notices[1].text, /reloaded: changed b\./);
});

test('a partial success names the failed server, keeps it out of what the session holds, and retries it next time', async () => {
  const s = setup({ reply: (plan) => ({ ok: true, failed: plan.rows.some((r) => r.name === 'bad') ? [{ name: 'bad', error: 'refused' }] : [] }) });
  s.setDesired([row('a'), row('good'), row('bad')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.notices[0].level, 'warning');
  assert.match(s.notices[0].text, /reloaded: added good; one failed: bad: refused\./);
  assert.ok(!/added good, bad/.test(s.notices[0].text));
  // `bad` is not held, so the next reload sends it again and `good` is not a difference.
  s.setDesired([row('a'), row('good'), row('bad'), row('c')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.deepEqual(s.requests[1].rows.map((r) => r.name).sort(), ['bad', 'c', 'good']);
  assert.deepEqual(s.requests[1].previous.map((r) => r.name), ['good']);
});

test('a row the backend leaves for a restart stays held as the session runs it, is told once, and a later drop still drops it', async () => {
  const launched = row('h', { headers: { A: '1' } });
  const changed = row('h', { headers: { A: '2' } });
  // The backend applies nothing for `h` and says it waits for a restart; it did not reload either.
  const s = setup({ answer: PI_LIKE, launch: [launched], reply: (plan) => ({ ok: true, restart: (plan.rows || []).some((r) => r.name === 'h') && plan.rows.find((r) => r.name === 'h').headers.A === '2' ? ['h'] : [], reloaded: false }) });
  s.setDesired([changed]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.length, 1);
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0].level, 'info', 'a restart is not a failure');
  assert.match(s.notices[0].text, /Restart the session to apply: h\./);
  assert.doesNotMatch(s.notices[0].text, /reloaded/, 'nothing was reloaded');
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.notices.length, 1, 'the same state is not announced twice');
  s.setDesired([]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  const last = s.requests.at(-1);
  assert.deepEqual(last.previous.map((r) => r.headers.A), ['1'], 'the session still held the launch version, so its drop is a drop');
  assert.deepEqual(last.rows, []);
});

test('a manual reload tells the backend it was asked for, and a settings change does not; failures are named without a reload too', async () => {
  const s = setup({ answer: PI_LIKE, launch: [row('a')], reply: (plan) => (plan.rows && plan.rows.some((r) => r.name === 'bad') ? { ok: true, failed: [{ name: 'bad', error: 'Pi cannot take this server name' }], reloaded: false } : { ok: true }) });
  await reload.requestReload('s1', { reason: 'manual' });
  await s.flush();
  assert.equal(s.requests.at(-1).manual, true);
  s.setDesired([row('a'), row('bad')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.requests.at(-1).manual, false);
  const last = s.notices.at(-1);
  assert.equal(last.level, 'warning');
  assert.match(last.text, /One failed: bad: Pi cannot take this server name\./);
  assert.doesNotMatch(last.text, /reloaded/);
});

test('a row the backend declines for good is not held and is said once, as not applied rather than as a restart (#917)', async () => {
  const s = setup({ answer: PI_LIKE, launch: [row('a')], reply: (plan) => ({ ok: true, declined: (plan.rows || []).filter((r) => r.name === 'x').map((r) => ({ name: r.name, error: 'the name is taken by a server from another CLI' })) }) });
  s.setDesired([row('a'), row('x')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0].level, 'info');
  assert.match(s.notices[0].text, /Not applied: x \(the name is taken by a server from another CLI\)\./);
  assert.doesNotMatch(s.notices[0].text, /Restart/);
  assert.doesNotMatch(s.notices[0].text, /added x/);
  reload.noteSettingsChanged('/p');
  await s.flush();
  assert.deepEqual(s.requests.at(-1).previous.map((r) => r.name), ['a'], 'x is not held');
  assert.equal(s.notices.filter((n) => /Not applied/.test(n.text)).length, 1, 'said once for the same state');
});

test('a name the backend reports as kept is not announced as dropped (#917)', async () => {
  const s = setup({ answer: PI_LIKE, launch: [row('a'), row('x')], reply: (plan) => ({ ok: true, kept: (plan.previous || []).some((r) => r.name === 'x') && !(plan.rows || []).some((r) => r.name === 'x') ? ['x'] : [] }) });
  s.setDesired([row('b')]);
  reload.noteSettingsChanged('/p');
  await s.flush();
  const text = s.notices.at(-1).text;
  assert.match(text, /added b/);
  assert.match(text, /dropped a/);
  assert.doesNotMatch(text, /x/, 'the server of that name the session runs stays, so it is not called dropped');
});
