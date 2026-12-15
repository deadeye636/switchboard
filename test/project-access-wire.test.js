'use strict';
// #918 T7: the wiring `main.js` calls. The secret once, a throw turns cross-project access off with a warning that
// names no path, `isForeignNetworkFile` reaches both the store and the check, and the ask's window door (T7b: an in-app
// box in the asked window, flash, cancel, answer by `event.sender`).
const test = require('node:test');
const assert = require('node:assert/strict');
const pa = require('../src/app/project-access');

const OWN = process.platform === 'win32' ? 'C:\\proj\\own' : '/proj/own';

function baseCtx(over = {}) {
  const lines = { warn: [], info: [] };
  const seen = { foreign: [] };
  const ctx = {
    dataDir: 'DATA',
    handleSecret: () => Buffer.alloc(32, 7),
    getProjectBlob: () => null,
    persistProjectBlob: () => {},
    getGlobalSettings: () => ({}),
    projectStates: () => new Map([[OWN, { registered: true }]]),
    displayNames: () => new Map(),
    exists: () => true,
    isForeignNetworkFile: (p) => { seen.foreign.push(p); return false; },
    isQuitting: () => false,
    log: { warn: (m) => lines.warn.push(m), info: (m) => lines.info.push(m), debug() {} },
    ...over,
  };
  return { ctx, lines, seen };
}

test('the secret is made once at wiring and the check works', async () => {
  let calls = 0;
  const { ctx } = baseCtx({ handleSecret: (dir) => { calls++; assert.equal(dir, 'DATA'); return Buffer.alloc(32, 7); } });
  const w = pa.wire(ctx);
  const access = w.forCaller({ sourceProjectPath: OWN, callerTag: 't', getWindow: () => null });
  assert.equal(calls, 1);
  assert.deepEqual((await access.check('read')).ok, true);
  w.forCaller({ sourceProjectPath: OWN, callerTag: 't2', getWindow: () => null });
  assert.equal(calls, 1);
  w.shutdown();
});

test('wire hands the grant-changed push to the store', () => {
  let pushed = 0;
  const OTHER = process.platform === 'win32' ? 'C:\\proj\\other' : '/proj/other';
  const { ctx } = baseCtx({
    notifyAccessChanged: () => { pushed++; },
    projectStates: () => new Map([[OWN, { registered: true }], [OTHER, { registered: true }]]),
  });
  pa.wire(ctx);
  assert.deepEqual(pa.writeGrant(OWN, OWN, { read: true }), { ok: false });
  assert.equal(pushed, 0, 'a refused write pushes nothing');
  assert.deepEqual(pa.writeGrant(OWN, OTHER, { read: true }), { ok: true });
  assert.equal(pushed, 1, 'a stored grant pushes once');
});

test('a secret that throws disables cross-project access with a warning that carries no path', async () => {
  const { ctx, lines } = baseCtx({ handleSecret: () => { const e = new Error('EACCES: permission denied, open C:\\secret\\place'); e.code = 'EACCES'; throw e; } });
  const w = pa.wire(ctx);
  assert.equal(w.forCaller({ sourceProjectPath: OWN, callerTag: 't', getWindow: () => null }), null);
  assert.doesNotThrow(() => w.shutdown());
  // The grant doors do not depend on the secret.
  const ipc = { handlers: new Map(), handle(ch, fn) { this.handlers.set(ch, fn); } };
  pa.registerIpc(ipc);
  assert.deepEqual((await ipc.handlers.get('mcp-access-projects')({})).map((r) => r.path), [OWN]);
  assert.equal(lines.warn.length, 1);
  assert.match(lines.warn[0], /EACCES/);
  assert.ok(!/DATA|place|[\\/]/.test(lines.warn[0]), lines.warn[0]);
});

test('isForeignNetworkFile reaches the store init (the picker rows) and the check (the project list)', async () => {
  const { ctx, seen } = baseCtx();
  const w = pa.wire(ctx);
  seen.foreign.length = 0;
  // The store: the picker's list asks the guard.
  const ipc = { handlers: new Map(), handle(ch, fn) { this.handlers.set(ch, fn); } };
  pa.registerIpc(ipc);
  const list = await ipc.handlers.get('mcp-access-projects')({});
  assert.deepEqual(list.map((r) => r.path), [OWN]);
  assert.ok(seen.foreign.includes(OWN), 'the store consulted the guard');
  // The check: a named project goes through projectList with the same guard.
  seen.foreign.length = 0;
  const access = w.forCaller({ sourceProjectPath: OWN, callerTag: 't', getWindow: () => null });
  const out = await access.listProjects();
  assert.ok(out.length >= 1);
  assert.ok(seen.foreign.includes(OWN), 'the access module consulted the guard');
});

test('a guard that is missing fails closed: the granted project is absent without it and present with it', async () => {
  const other = process.platform === 'win32' ? 'C:\\proj\\other' : '/proj/other';
  const blobs = { [other]: { mcpAccess: { read: [OWN] } } };
  const common = {
    projectStates: () => new Map([[OWN, { registered: true }], [other, { registered: true }]]),
    getProjectBlob: (p) => blobs[p] || null,
  };
  const withGuard = pa.wire(baseCtx(common).ctx);
  const rowsWith = await withGuard.forCaller({ sourceProjectPath: OWN, callerTag: 't', getWindow: () => null }).listProjects();
  assert.equal(rowsWith.length, 2, 'the granting project is listed with the guard');
  const without = pa.wire(baseCtx({ ...common, isForeignNetworkFile: undefined }).ctx);
  const rowsWithout = await without.forCaller({ sourceProjectPath: OWN, callerTag: 't', getWindow: () => null }).listProjects();
  assert.equal(rowsWithout.length, 1, 'only the own project without the guard');
});

function fakeContents() {
  const wc = {
    sent: [], listeners: new Map(), destroyed: false, crashed: false,
    loading: false, isLoading: () => wc.loading,
    isDestroyed: () => wc.destroyed, isCrashed: () => wc.crashed,
    send: (ch, payload) => { wc.sent.push([ch, payload]); },
    on: (ev, fn) => { wc.listeners.set(ev, [...(wc.listeners.get(ev) || []), fn]); },
    removeListener: (ev, fn) => { wc.listeners.set(ev, (wc.listeners.get(ev) || []).filter((f) => f !== fn)); },
    emit: (ev, ...a) => { for (const f of [...(wc.listeners.get(ev) || [])]) f(...a); },
    count: () => [...wc.listeners.values()].reduce((n, l) => n + l.length, 0),
  };
  return wc;
}

function fakeWindow(over = {}) {
  const wc = fakeContents();
  const w = { flashes: [], destroyed: false, minimized: false, visible: true, focused: true, webContents: wc,
    isDestroyed: () => w.destroyed, isMinimized: () => w.minimized, isVisible: () => w.visible, isFocused: () => w.focused,
    flashFrame: (on) => { w.flashes.push(on); } };
  return Object.assign(w, over);
}

const ASK = { message: 'm', detail: 'd', buttons: ['a', 'b', 'c'], defaultId: 2, cancelId: 2 };

test('askUser sends the ask to the window and settles with the index the same web contents answers', async () => {
  const { askUser, answer } = pa.electronParts({ newId: () => 'ask-1' });
  const win = fakeWindow();
  const pending = askUser({ window: win, ...ASK });
  assert.deepEqual(win.webContents.sent, [['project-access-ask', { id: 'ask-1', message: 'm', detail: 'd', buttons: ['a', 'b', 'c'] }]]);
  assert.deepEqual(answer({ sender: win.webContents }, 'ask-1', 1), { ok: true });
  assert.equal((await pending).response, 1);
  assert.equal(win.webContents.count(), 0, 'its listeners are gone with it');
  assert.deepEqual(answer({ sender: win.webContents }, 'ask-1', 0), { ok: false }, 'a settled id is ignored');
});

test('an answer from another window, for an unknown id or with a bad index is ignored', async () => {
  const { askUser, answer } = pa.electronParts({ newId: () => 'x' });
  const win = fakeWindow();
  const other = fakeWindow();
  const pending = askUser({ window: win, ...ASK });
  assert.deepEqual(answer({ sender: other.webContents }, 'x', 0), { ok: false });
  assert.deepEqual(answer({ sender: win.webContents }, 'nope', 0), { ok: false });
  assert.deepEqual(answer({ sender: win.webContents }, 'x', 3), { ok: false });
  assert.deepEqual(answer({ sender: win.webContents }, 'x', 'a'), { ok: false });
  assert.deepEqual(answer({}, 'x', 0), { ok: false });
  assert.deepEqual(answer({ sender: win.webContents }, 'x', 0), { ok: true });
  assert.equal((await pending).response, 0);
});

test('the abort sends the cancel push and settles with the cancel response, without an answer', async () => {
  const { askUser, answer } = pa.electronParts({ newId: () => 'c1' });
  const win = fakeWindow();
  const ac = new AbortController();
  const pending = askUser({ window: win, ...ASK, signal: ac.signal });
  ac.abort();
  assert.equal((await pending).response, 2);
  assert.deepEqual(win.webContents.sent[1], ['project-access-ask-cancel', 'c1']);
  assert.deepEqual(answer({ sender: win.webContents }, 'c1', 0), { ok: false });
  const again = new AbortController();
  again.abort();
  assert.equal((await askUser({ window: fakeWindow(), ...ASK, signal: again.signal })).response, 2, 'an already aborted signal settles at once');
});

test('flash: only when not focused, stopped when the ask settles (answer, abort, refusal)', async () => {
  const { askUser, answer } = pa.electronParts({ newId: () => 'f' });
  const focused = fakeWindow();
  const p1 = askUser({ window: focused, ...ASK });
  answer({ sender: focused.webContents }, 'f', 0);
  await p1;
  assert.deepEqual(focused.flashes, []);
  const away = fakeWindow({ focused: false });
  const p2 = askUser({ window: away, ...ASK });
  assert.deepEqual(away.flashes, [true]);
  answer({ sender: away.webContents }, 'f', 2);
  await p2;
  assert.deepEqual(away.flashes, [true, false]);
  const ac = new AbortController();
  const gone = fakeWindow({ focused: false });
  const p3 = askUser({ window: gone, ...ASK, signal: ac.signal });
  ac.abort();
  await p3;
  assert.deepEqual(gone.flashes, [true, false]);
  const nav = fakeWindow({ focused: false });
  const p4 = askUser({ window: nav, ...ASK });
  nav.webContents.emit('render-process-gone');
  await assert.rejects(p4);
  assert.deepEqual(nav.flashes, [true, false]);
  const throwing = fakeWindow({ focused: false, flashFrame: () => { throw new Error('gone'); } });
  const p5 = askUser({ window: throwing, ...ASK });
  throwing.webContents.emit('destroyed');
  await assert.rejects(p5);
});

test('a minimised or hidden window is asked (flash, box waits); a destroyed one and a gone renderer refuse at once', async () => {
  const { askUser, windowUsable, answer } = pa.electronParts({ newId: () => 'm' });
  assert.equal(windowUsable(fakeWindow()), true);
  assert.equal(windowUsable(fakeWindow({ minimized: true, focused: false })), true);
  assert.equal(windowUsable(fakeWindow({ visible: false, focused: false })), true);
  assert.equal(windowUsable(fakeWindow({ destroyed: true })), false);
  assert.equal(windowUsable(null), false);
  assert.equal(windowUsable({ isDestroyed() { throw new Error('gone'); } }), false);
  const dead = fakeWindow(); dead.webContents.destroyed = true;
  assert.equal(windowUsable(dead), false);
  const crashed = fakeWindow(); crashed.webContents.crashed = true;
  assert.equal(windowUsable(crashed), false);
  const min = fakeWindow({ minimized: true, focused: false });
  const pending = askUser({ window: min, ...ASK });
  assert.deepEqual(min.flashes, [true]);
  assert.equal(min.webContents.sent[0][0], 'project-access-ask');
  answer({ sender: min.webContents }, 'm', 2);
  assert.equal((await pending).response, 2);
  await assert.rejects(askUser({ window: dead, ...ASK }));
  await assert.rejects(askUser({ window: fakeWindow({ destroyed: true }), ...ASK }));
});

test('a window whose page is still loading cannot take the ask: refused at once, nothing sent', async () => {
  const { askUser, windowUsable } = pa.electronParts({ newId: () => 'l' });
  const win = fakeWindow(); win.webContents.loading = true;
  assert.equal(windowUsable(win), false);
  await assert.rejects(askUser({ window: win, ...ASK }));
  assert.deepEqual(win.webContents.sent, []);
  win.webContents.loading = false;
  assert.equal(windowUsable(win), true);
});

test('a reload, a crash or a closing window settles the open ask as not answered; a frame or in-page navigation does not', async () => {
  const { askUser } = pa.electronParts({ newId: () => 'n' });
  for (const [ev, arg] of [['did-start-navigation', { isMainFrame: true, isSameDocument: false }], ['render-process-gone'], ['destroyed']]) {
    const win = fakeWindow();
    const pending = askUser({ window: win, ...ASK });
    win.webContents.emit(ev, arg);
    await assert.rejects(pending, undefined, ev);
    assert.equal(win.webContents.count(), 0);
  }
  const win = fakeWindow();
  const pending = askUser({ window: win, ...ASK });
  win.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(win.webContents.count(), 3, 'still waiting');
  const sent = fakeWindow();
  sent.webContents.send = () => { throw new Error('boom'); };
  await assert.rejects(askUser({ window: sent, ...ASK }));
  win.webContents.emit('destroyed');
  await assert.rejects(pending);
});

test('registerIpc answers project-access-answer through the wired door; unwired it answers not ok', async () => {
  const ipc = { handlers: new Map(), handle(ch, fn) { this.handlers.set(ch, fn); } };
  pa.registerIpc(ipc);
  assert.ok(ipc.handlers.has('project-access-answer'));
  const { ctx } = baseCtx();
  pa.wire(ctx);
  assert.deepEqual(await ipc.handlers.get('project-access-answer')({ sender: {} }, 'nope', 0), { ok: false });
});
