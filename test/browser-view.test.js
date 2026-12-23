'use strict';
// #952 (spec 52): the Electron half over a faked Electron: the guard, where the page is, and when it ends. What Chromium really does with
// a held or stopped navigation is measured by scripts/measure-browser-view.js, not here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createBrowserService } = require('../src/app/browser-view');
const { browserVerdict } = require('../src/shared/browser-address');

let ids = 0;
function setup({ answers = [], lists = {} } = {}) {
  const profiles = new Map();
  const log = { recorded: [], pushed: [], asked: [] };
  class Contents extends EventEmitter {
    constructor(profile) {
      super();
      Object.assign(this, { id: ++ids, profile, url: '', gone: false, stopped: 0 });
      this.debugger = Object.assign(new EventEmitter(), { attach() {}, sendCommand: async (m) => (m === 'Runtime.evaluate' ? { result: { value: JSON.stringify([this.url, 't']) } } : {}) });
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false, clear() {} };
    }
    setWindowOpenHandler(fn) { this.popup = fn; }
    isDestroyed() { return this.gone; } isLoading() { return false; } isFocused() { return false; } getURL() { return this.url; } getTitle() { return 't'; }
    stop() { this.stopped += 1; }
    close() { this.gone = true; this.emit('destroyed'); }
    request(url, type = 'mainFrame') { return new Promise((r) => this.profile.hook({ id: ++ids, url, resourceType: type, webContentsId: this.id }, r)); }
    async loadURL(url) { await new Promise((r) => setTimeout(r, 5)); if (/never/.test(url)) { this.url = url; return new Promise(() => {}); } const r = await this.request(url); if (r.cancel) throw Object.assign(new Error('x'), { code: 'ERR_ABORTED' }); this.url = url; }
  }
  class View { constructor(o) { this.webContents = new Contents(profile(o.webPreferences.partition)); this.prefs = o.webPreferences; this.visible = true; } setBounds(b) { this.bounds = b; } setVisible(v) { this.visible = v; } }
  const content = () => ({ children: [], addChildView(v) { if (v.parent) v.parent.children.splice(v.parent.children.indexOf(v), 1); v.parent = this; this.children.push(v); } });
  class Win extends EventEmitter { constructor() { super(); this.contentView = content(); this.gone = false; Win.all.push(this); } isDestroyed() { return this.gone; } destroy() { this.gone = true; this.emit('closed'); } }
  Win.all = [];
  function profile(name) {
    if (!profiles.has(name)) profiles.set(name, Object.assign(new EventEmitter(), { webRequest: { onBeforeRequest(_f, fn) { profiles.get(name).hook = fn; } }, setPermissionRequestHandler(fn) { this.permission = fn; }, setPermissionCheckHandler() {} }));
    return profiles.get(name);
  }
  const appWindow = () => {
    const w = new EventEmitter();
    const sender = Object.assign(new EventEmitter(), { getZoomFactor: () => 1.5, focus() {}, send: (_c, s) => log.pushed.push(s) });
    return Object.assign(w, { contentView: content(), webContents: sender, isDestroyed: () => false });
  };
  const windows = [appWindow(), appWindow()];
  const service = createBrowserService({
    electron: { WebContentsView: View, BaseWindow: Win, BrowserWindow: { fromWebContents: (s) => windows.find((w) => w.webContents === s) || null }, session: { fromPartition: profile } },
    access: { verdict: (a) => browserVerdict(a, lists), set: () => ({ ok: true }) },
    consent: { forSession: () => { const allowed = new Set(); return { ask: async (q) => { if (allowed.has(q.subject)) return { ok: true, answer: 'earlier' }; log.asked.push(q.subject); const answer = await answers.shift(); return { ok: answer !== 'deny', answer }; }, allow: (s) => allowed.add(s), release() {} }; }, shutdown() {} },
    windows: () => windows, record: (...a) => log.recorded.push(a), hash: (o) => `h(${o})`,
  });
  const ipc = { handlers: {}, handle(n, fn) { this.handlers[n] = fn; }, on(n, fn) { this.handlers[n] = fn; } };
  service.registerIpc(ipc);
  let id = 's1';
  const open = (tag = 't1', sessionId = () => id, projectPath = '/p') => service.forSession({ tag, projectPath, sessionId, getWindow: () => windows[0] });
  const views = () => [...Win.all.filter((w) => !w.gone), ...windows].flatMap((w) => w.contentView.children);
  return { service, ipc: ipc.handlers, windows, log, open, views, hosts: () => Win.all.filter((w) => !w.gone), profiles, rename: (n) => { id = n; } };
}

test('a local page opens without a question, in a hidden window, with a profile per project', async () => {
  const h = setup();
  const b = h.open();
  assert.deepEqual(await b.open('localhost:3000'), { ok: true, answer: 'local', url: 'http://localhost:3000/', title: 't' });
  assert.equal(h.hosts().length, 1);
  assert.equal(h.hosts()[0].contentView.children.length, 1);
  const [view] = h.views();
  assert.equal(view.prefs.partition, 'persist:browser-h(/p)');
  assert.equal(view.prefs.sandbox, true);
  assert.equal(view.prefs.preload, undefined);
  assert.deepEqual(view.webContents.popup(), { action: 'deny' });
  let allowed = null;
  h.profiles.get(view.prefs.partition).permission(null, 'media', (v) => { allowed = v; });
  assert.equal(allowed, false);
  await h.open('t2', () => 's2', '/p/.claude/worktrees/x').open('localhost');
  assert.equal(h.views()[1].prefs.partition, view.prefs.partition, 'a worktree shares its project');
});

test('another address asks before anything is made; a no makes no page and is recorded', async () => {
  const h = setup({ answers: ['deny', 'once'] });
  const b = h.open();
  assert.match((await b.open('example.org')).error, /did not allow example\.org/);
  assert.equal(h.views().length, 0);
  assert.equal((await b.open('other.example')).ok, true);
  assert.deepEqual(h.log.recorded, [['s1', 'Browser asked: denied', 'example.org'], ['s1', 'Browser asked: allowed once', 'other.example']]);
});

test('the guard holds what the page itself starts: a no stops the navigation, other requests pass, files never open', async () => {
  const h = setup({ answers: ['deny'], lists: { block: ['blocked.example'] } });
  const b = h.open();
  await b.open('localhost');
  const wc = h.views()[0].webContents;
  assert.deepEqual(await wc.request('https://example.org/'), { cancel: true });
  assert.equal(wc.stopped, 1);
  assert.deepEqual(await wc.request('https://cdn.example/x.js', 'script'), { cancel: false });
  assert.deepEqual(await wc.request('file:///etc/passwd'), { cancel: true });
  assert.deepEqual(await wc.request('https://blocked.example/'), { cancel: true });
  assert.deepEqual(h.log.asked, ['example.org']);
  const r = await b.act(async () => { await wc.request('file:///x'); return 1; });
  assert.match(r.refused, /Only http and https/);
});

test('the pane takes the page into its window, scaled by the zoom, and gives it back', async () => {
  const h = setup();
  const b = h.open();
  await b.open('localhost');
  const [view] = h.views();
  const place = (w, rect, id = 's1') => h.ipc['browser-place']({ sender: h.windows[w].webContents }, id, rect);
  place(0, { x: 10, y: 20, width: 100, height: 50 });
  assert.equal(view.parent, h.windows[0].contentView);
  assert.deepEqual(view.bounds, { x: 15, y: 30, width: 150, height: 75 });
  h.ipc['browser-cover']({ sender: h.windows[0].webContents }, 's1', true);
  assert.equal(view.visible, false);
  h.ipc['browser-cover']({ sender: h.windows[1].webContents }, 's1', false);
  assert.equal(view.visible, false, 'only the window that shows it');
  // It moved to the other window; a late word from the first one changes nothing.
  place(1, { x: 0, y: 0, width: 10, height: 10 });
  place(0, null);
  assert.equal(view.parent, h.windows[1].contentView);
  h.windows[1].emit('closed');
  assert.equal(view.parent, h.hosts()[0].contentView, 'the page outlives the window');
  assert.equal(view.visible, true);
  place(0, { x: 0, y: 0, width: 5, height: 5 }, 'unknown');
  place(0, { x: 'a' });
  assert.equal(view.parent, h.hosts()[0].contentView);
});

test('it ends with its session, with End and with the app, and takes the hidden window with it', async () => {
  const h = setup();
  const b = h.open();
  await b.open('localhost');
  const [view] = h.views();
  h.rename('s2');
  assert.equal(h.ipc['browser-list']()[0].sessionId, 's2', 'a new session id is followed');
  assert.deepEqual(await h.ipc['browser-control'](null, 's2', 'end'), { ok: true });
  assert.equal(view.webContents.gone, true);
  assert.equal(h.hosts().length, 0);
  assert.equal(h.log.pushed.at(-1).active, false);
  await assert.rejects(b.act(() => 1), /No page is open/);
  await b.open('localhost');
  b.release();
  b.release();
  assert.equal(h.hosts().length, 0);
  const c = h.open('t3');
  await c.open('localhost');
  h.service.endAll();
  assert.equal(h.hosts().length, 0);
});

test('an address the user types opens without a question', async () => {
  const h = setup();
  const b = h.open();
  await b.open('localhost');
  assert.equal((await h.ipc['browser-control'](null, 's1', 'open', 'example.org')).ok, true);
  assert.deepEqual(h.log.asked, []);
  assert.match((await h.ipc['browser-control'](null, 's1', 'open', 'file:///x')).error, /Only http/);
});

test('the group is offered only with a browser behind it, and releasing the launch ends the browser once', async () => {
  const bridge = require('../src/servers/mcp-bridge');
  const { ownServerSource } = require('../src/app/mcp-inject');
  const names = (browser) => { const e = bridge.createHttpEntry({ sessionId: 'x' + Math.random(), getWindow: () => null, groups: ['browser'], browser }); const t = bridge.toolsForEntry(e).map((x) => x.name); bridge.shutdownMcpServer(e.sessionId); return t; };
  assert.deepEqual(names(null), []);
  assert.ok(names({}).includes('browserOpen'));
  let ended = 0;
  let got = null;
  const source = ownServerSource({ backend: { acceptsMcpTransports: ['http'] }, groups: ['browser'], browser: { release() { ended += 1; } }, registerSession: async (r) => { got = r; return { url: 'http://127.0.0.1:1/mcp', token: 't', release() {} }; } });
  assert.equal((await source()).length, 1);
  assert.ok(got.browser);
  source.release();
  source.release();
  assert.equal(ended, 1);
});

test('a page that hangs a call does not keep the browser from being closed', async () => {
  const h = setup();
  const b = h.open();
  const stuck = b.open('localhost/never');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await b.close(), true);
  assert.equal((await stuck).ok, false);
  assert.equal((await b.open('localhost')).ok, true, 'and the next page opens');
});

test('a no to an older navigation neither stops the newer one nor is told as its refusal', async () => {
  let answer;
  const h = setup({ answers: [new Promise((r) => { answer = r; })] });
  const b = h.open();
  await b.open('localhost');
  const wc = h.views()[0].webContents;
  const old = wc.request('https://evil.example/');
  assert.equal((await b.open('localhost/two')).ok, true);
  const act = b.act(async () => { answer('deny'); await old; return 1; });
  assert.equal((await act).refused, '');
  assert.equal(wc.stopped, 0);
});

test('a pane that opens again is not left hidden by what lay over the last one', async () => {
  const h = setup();
  const b = h.open();
  await b.open('localhost');
  const [view] = h.views();
  const from = { sender: h.windows[0].webContents };
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  h.ipc['browser-place'](from, 's1', rect);
  h.ipc['browser-cover'](from, 's1', true);
  h.ipc['browser-place'](from, 's1', null);
  h.ipc['browser-place'](from, 's1', rect);
  assert.equal(view.visible, true);
  h.ipc['browser-cover'](from, 's1', true);
  h.ipc['browser-place']({ sender: h.windows[1].webContents }, 's1', rect);
  assert.equal(view.visible, true);
});

test('the empty page loads nothing from the web, and a blocked address is out of reach for every request', async () => {
  const h = setup({ lists: { block: ['blocked.example'] } });
  const b = h.open();
  await b.open('about:blank');
  const wc = h.views()[0].webContents;
  assert.deepEqual(await wc.request('https://any.example/', 'subFrame'), { cancel: true });
  assert.deepEqual(await wc.request('data:image/png;base64,AA', 'image'), { cancel: false });
  wc.url = 'about:blank#x'; // what a script makes of it with location.hash
  assert.deepEqual(await wc.request('https://any.example/', 'subFrame'), { cancel: true });
  await b.open('localhost');
  assert.deepEqual(await wc.request('https://any.example/', 'subFrame'), { cancel: false });
  assert.deepEqual(await wc.request('https://blocked.example/', 'subFrame'), { cancel: true });
  assert.deepEqual(await wc.request('wss://blocked.example/', 'webSocket'), { cancel: true });
  const worker = (url) => new Promise((r) => wc.profile.hook({ id: 0, url, resourceType: 'xhr' }, r));
  assert.deepEqual(await worker('https://blocked.example/'), { cancel: true }, 'a worker names no page');
  assert.deepEqual(await worker('https://any.example/'), { cancel: false });
});

test('a page that keeps asking for new addresses is refused unasked after a few', async () => {
  const h = setup({ answers: Array(9).fill('deny') });
  const b = h.open();
  await b.open('localhost');
  const wc = h.views()[0].webContents;
  for (let i = 0; i < 8; i++) assert.deepEqual(await wc.request(`https://a${i}.example/`), { cancel: true });
  assert.equal(h.log.asked.length, 5);
  assert.match((await b.open('other.example')).error, /did not allow/, 'the agent can still ask');
  assert.equal(h.log.asked.length, 6);
});

test('a close that comes while the user is asked, or while the page is made, wins over the open', async () => {
  let answer;
  const h = setup({ answers: [new Promise((r) => { answer = r; })] });
  const b = h.open();
  const asked = b.open('example.org');
  await new Promise((r) => setImmediate(r));
  assert.equal(await b.close(), false);
  answer('once');
  assert.deepEqual(await asked, { ok: false, error: 'The browser was ended.' });
  assert.equal(h.views().length, 0);
  const made = b.open('localhost');
  while (!h.views().length) await Promise.resolve();
  await b.close();
  await assert.rejects(made, /was ended/);
  await assert.rejects(b.act(() => 1), /No page is open/);
  assert.equal(h.hosts().length, 0);
});

test('an open does not wait for a question an older navigation raised', async () => {
  const h = setup({ answers: [new Promise(() => {})] });
  const b = h.open();
  await b.open('localhost');
  h.views()[0].webContents.request('https://evil.example/');
  const r = await Promise.race([b.open('localhost/two'), new Promise((x) => setTimeout(x, 3000, 'waited'))]);
  assert.equal(r.ok, true);
});
