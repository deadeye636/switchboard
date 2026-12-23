'use strict';
// #952 (spec 52): what an address is, the two lists, and the question behind them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserAddress, browserLists, browserVerdict } = require('../src/shared/browser-address');
const { createBrowserAccess } = require('../src/app/browser-access');
const { createConsent, MAX_WAITING } = require('../src/app/consent');

test('an address is local, web, blank or refused, and its entry is the host with an unusual port', () => {
  const cases = {
    'localhost:3000/a?b': ['local', 'localhost:3000'], 'http://127.0.0.1': ['local', '127.0.0.1'], 'http://127.1:8080': ['local', '127.0.0.1:8080'],
    'http://[::1]:5173/': ['local', '[::1]:5173'], 'app.localhost': ['local', 'app.localhost'], 'about:blank': ['blank', ''],
    'example.org': ['web', 'example.org'], 'HTTP://Example.ORG.:80/x': ['web', 'example.org'], 'https://example.org:8443': ['web', 'example.org:8443'],
    'https://user:pw@example.org/': ['web', 'example.org'], 'http://localhost.example.org': ['web', 'localhost.example.org'], 'http://127.0.0.1.example.org': ['web', '127.0.0.1.example.org'],
    'http://localhost@evil.example': ['web', 'evil.example'], 'http://192.168.0.1': ['web', '192.168.0.1'],
    'file:///etc/passwd': ['refused', ''], 'javascript:alert(1)': ['refused', ''], 'data:text/html,x': ['refused', ''], 'chrome://settings': ['refused', ''], '': ['refused', ''], 'a b': ['refused', ''],
  };
  for (const [text, [kind, entry]] of Object.entries(cases)) {
    const a = browserAddress(text);
    assert.deepEqual([a.kind, a.entry], [kind, entry], text);
  }
  assert.equal(browserAddress('localhost:3000').url, 'http://localhost:3000/');
  assert.equal(browserAddress('example.org').url, 'https://example.org/');
});

test('the project list wins over the global one, blocking over allowing, and a list can block a local address', () => {
  const v = (text, project, global) => browserVerdict(browserAddress(text), project, global);
  assert.equal(v('example.org'), 'ask');
  assert.equal(v('localhost:3000'), 'local');
  assert.equal(v('example.org', { allow: ['example.org'] }, { block: ['example.org'] }), 'allowed');
  assert.equal(v('example.org', { block: ['example.org'] }, { allow: ['example.org'] }), 'blocked');
  assert.equal(v('localhost:3000', null, { block: ['localhost:3000'] }), 'blocked');
  assert.equal(v('www.example.org', { allow: ['example.org'] }), 'ask', 'exactly the host');
  assert.equal(v('file:///x', { allow: ['x'] }), 'refused');
  assert.deepEqual(browserLists({ allow: ['Example.org', 'ok.example', 5], block: 'x' }), { allow: ['ok.example'], block: [] });
});

function store() {
  const projects = new Map();
  let global = { other: 1 };
  const access = createBrowserAccess({
    getProjectBlob: (o) => projects.get(o), persistProjectBlob: (o, v) => projects.set(o, v),
    getGlobalSettings: () => global, mergeGlobalSettings: (p) => { global = { ...global, ...p }; },
  });
  return { access, projects, global: () => global };
}

test('an entry goes to one list of a scope, keeps the rest of the blob, and a worktree uses its project', () => {
  const s = store();
  assert.deepEqual(s.access.set({ projectPath: '/p', list: 'allow', entry: 'https://Example.org/x' }), { ok: true, entry: 'example.org' });
  s.access.set({ projectPath: '/p', list: 'block', entry: 'example.org' });
  assert.deepEqual(s.access.lists('/p'), { allow: [], block: ['example.org'] });
  assert.deepEqual(s.access.lists('/p/.claude/worktrees/x'), { allow: [], block: ['example.org'] });
  s.access.set({ list: 'allow', entry: 'a.example' });
  assert.equal(s.global().other, 1);
  s.access.set({ list: 'allow', entry: 'a.example', on: false });
  assert.deepEqual(s.access.lists(null), { allow: [], block: [] });
  assert.equal(s.access.set({ list: 'allow', entry: 'file:///x' }).ok, false);
  assert.equal(s.access.set({ list: 'other', entry: 'a.example' }).ok, false);
});

function asker(answers) {
  const shown = [];
  const timers = [];
  const consent = createConsent({
    windowUsable: (w) => w === 'win', isQuitting: () => false,
    askUser: (q) => { shown.push(q); const a = answers.shift(); return typeof a === 'function' ? a(q) : Promise.resolve({ response: a }); },
    setTimer: (fn) => { timers.push(fn); return fn; }, clearTimer: () => {},
  });
  return { consent, shown, timers };
}
const q = (subject, extra) => ({ subject, title: 'T', message: 'm', always: [], ...extra });

test('once and deny last for the session that asked, and only for it', async () => {
  const h = asker([0, 1, 1]);
  const a = h.consent.forSession({ getWindow: () => 'win' });
  assert.deepEqual(await a.ask(q('x')), { ok: true, answer: 'once' });
  assert.equal((await a.ask(q('x'))).answer, 'earlier');
  assert.deepEqual(await a.ask(q('y')), { ok: false, answer: 'deny' });
  assert.deepEqual(await a.ask(q('y')), { ok: false, answer: 'denied-earlier' });
  const b = h.consent.forSession({ getWindow: () => 'win' });
  assert.equal((await b.ask(q('x'))).answer, 'deny');
  assert.equal(h.shown.length, 3);
  assert.deepEqual(h.shown[0].buttons, ['Allow once', 'Deny']);
  assert.equal(h.shown[0].defaultId, 1);
});

test('"always" writes the picked list; a list the user filled meanwhile spares the question', async () => {
  const wrote = [];
  const always = ['project', 'global'].map((scope) => ({ scope, label: scope, write: () => { wrote.push(scope); return { ok: true }; } }));
  const h = asker([2]);
  const s = h.consent.forSession({ getWindow: () => 'win' });
  assert.deepEqual(await s.ask(q('x', { always })), { ok: true, answer: 'always', scope: 'global' });
  assert.deepEqual(wrote, ['global']);
  assert.equal((await s.ask(q('y', { recheck: () => true }))).answer, 'granted');
  assert.equal(h.shown.length, 1);
});

test('calls about one subject share the box, another waits its turn, and the queue is bounded', async () => {
  let release;
  const h = asker([() => new Promise((r) => { release = () => r({ response: 0 }); }), 0, 0, 0, 0]);
  const s = h.consent.forSession({ getWindow: () => 'win' });
  const first = [s.ask(q('x')), s.ask(q('x'))];
  const others = Array.from({ length: MAX_WAITING }, (_, i) => s.ask(q(`o${i}`)));
  await new Promise((r) => setImmediate(r));
  assert.equal(h.shown.length, 1);
  assert.equal((await others.at(-1)).answer, 'busy');
  release();
  assert.deepEqual((await Promise.all(first)).map((r) => r.answer), ['once', 'once']);
  assert.ok((await Promise.all(others.slice(0, -1))).every((r) => r.ok));
});

test('no answer, no window, a session that ends and a quitting app all refuse and are not remembered as a no', async () => {
  const never = (x) => new Promise((r) => x.signal.addEventListener('abort', () => r({ response: x.cancelId })));
  const h = asker([never, never, never, 0]);
  const s = h.consent.forSession({ getWindow: () => 'win' });
  const late = s.ask(q('x'));
  await new Promise((r) => setImmediate(r));
  h.timers[0]();
  assert.deepEqual(await late, { ok: false, answer: 'no-answer' });
  assert.equal((await h.consent.forSession({ getWindow: () => null }).ask(q('x'))).answer, 'no-window');
  const gone = h.consent.forSession({ getWindow: () => 'win' });
  const open = gone.ask(q('x'));
  await new Promise((r) => setImmediate(r));
  gone.release();
  assert.equal((await open).answer, 'ended');
  const last = s.ask(q('x'));
  await new Promise((r) => setImmediate(r));
  h.consent.shutdown();
  assert.equal((await last).answer, 'ended');
  assert.equal((await s.ask(q('z'))).answer, 'ended');
});

test('a settings write from the renderer never changes the stored lists', () => {
  const settings = require('../src/app/settings');
  const stored = { browserAccess: { allow: ['a.example'], block: [] }, mcpAccess: { read: ['/x'] } };
  assert.deepEqual(settings.reattachProjectGrant('global', { a: 1, browserAccess: { allow: [] } }, stored), { a: 1, browserAccess: stored.browserAccess });
  assert.deepEqual(settings.reattachProjectGrant('project:/p', { a: 1 }, stored), { a: 1, ...stored });
  assert.deepEqual(settings.reattachProjectGrant('global', { browserAccess: { allow: ['x'] } }, {}), {});
  assert.deepEqual(settings.reattachProjectGrant('other', { browserAccess: 1 }, stored), { browserAccess: 1 });
});
