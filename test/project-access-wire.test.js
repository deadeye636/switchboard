'use strict';
// #918 T7: the wiring `main.js` calls. The secret once, a throw turns cross-project access off with a warning that
// names no path, `isForeignNetworkFile` reaches both the store and the check, and the ask's Electron parts.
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
    dialog: { showMessageBox: async () => ({ response: 2 }) },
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

function fakeWindow(over = {}) {
  const w = { flashed: 0, destroyed: false, minimized: false, visible: true, focused: true,
    isDestroyed: () => w.destroyed, isMinimized: () => w.minimized, isVisible: () => w.visible, isFocused: () => w.focused,
    flashFrame: (on) => { if (on) w.flashed++; } };
  return Object.assign(w, over);
}

test('askUser flashes the frame only for an unfocused window and shows the box with cancelId and signal', async () => {
  const shown = [];
  const { askUser } = pa.electronParts({ dialog: { showMessageBox: async (win, o) => { shown.push({ win, o }); return { response: 1 }; } } });
  const signal = new AbortController().signal;
  const focused = fakeWindow();
  const r1 = await askUser({ window: focused, message: 'm', detail: 'd', buttons: ['a', 'b', 'c'], defaultId: 2, cancelId: 2, signal });
  assert.equal(focused.flashed, 0);
  assert.equal(r1.response, 1);
  assert.equal(shown[0].win, focused);
  assert.equal(shown[0].o.cancelId, 2);
  assert.equal(shown[0].o.signal, signal);
  assert.deepEqual(shown[0].o.buttons, ['a', 'b', 'c']);
  const away = fakeWindow({ focused: false });
  await askUser({ window: away, message: 'm', detail: 'd', buttons: ['a'], defaultId: 0, cancelId: 0, signal });
  assert.equal(away.flashed, 1);
});

test('windowUsable is false for a destroyed, minimised or hidden window and for none', () => {
  const { windowUsable } = pa.electronParts({ dialog: {} });
  assert.equal(windowUsable(fakeWindow()), true);
  assert.equal(windowUsable(fakeWindow({ destroyed: true })), false);
  assert.equal(windowUsable(fakeWindow({ minimized: true })), false);
  assert.equal(windowUsable(fakeWindow({ visible: false })), false);
  assert.equal(windowUsable(null), false);
  assert.equal(windowUsable({ isDestroyed() { throw new Error('gone'); } }), false);
});

test('askUser stops the flash when the box settles, only if it started it', async () => {
  const flashes = [];
  const mk = (focused) => fakeWindow({ focused, flashFrame: (on) => flashes.push(on) });
  const ok = pa.electronParts({ dialog: { showMessageBox: async () => ({ response: 0 }) } });
  await ok.askUser({ window: mk(false), message: 'm', buttons: ['a'], defaultId: 0, cancelId: 0 });
  assert.deepEqual(flashes, [true, false]);
  flashes.length = 0;
  await ok.askUser({ window: mk(true), message: 'm', buttons: ['a'], defaultId: 0, cancelId: 0 });
  assert.deepEqual(flashes, [], 'a focused window never flashed, so nothing to stop');
  const failing = pa.electronParts({ dialog: { showMessageBox: async () => { throw new Error('closed'); } } });
  await assert.rejects(() => failing.askUser({ window: mk(false), message: 'm', buttons: ['a'], defaultId: 0, cancelId: 0 }));
  assert.deepEqual(flashes, [true, false], 'stopped also when the box fails');
  const throwing = { isFocused: () => false, flashFrame: (on) => { if (!on) throw new Error('gone'); } };
  await assert.doesNotReject(() => ok.askUser({ window: throwing, message: 'm', buttons: ['a'], defaultId: 0, cancelId: 0 }));
});
