// scripts/measure-browser-view.js — can a page live inside the app and be driven by an agent (#952)?
//
//   node_modules/.bin/electron scripts/measure-browser-view.js [--case=layers|background|ask|worker|cookies|all] [--keep=<dir>]
//
// It asks Electron, not the app: windows of its own, a user data folder of its own that is removed afterwards, and a web
// server on 127.0.0.1. "Another address" is that same server under its other name, so nothing leaves the machine.
//
//   layers      what is on top: an HTML menu over a WebContentsView, over a picture put in its place, over a <webview>.
//               Records this script's own window only, never the screen. --keep saves the pictures there.
//   background  where a page has to be so that an agent can click, type, read the console and take a picture while nobody
//               sees it; what the page can reach; whether it survives a move to another window.
//   ask         whether a navigation to another address waits for an answer, and what is left on screen after a refusal.
//               `request` holds the request (webRequest); `stop` does too and stops the navigation on a no instead of
//               cancelling the request; `event` refuses at once and loads the address after the answer.
//   worker      whether a page that a service worker answers still passes the hook (an address allowed earlier could leave one),
//               with and without `Network.setBypassServiceWorker`.
//   cookies     which cookies are left after a restart.
//
// Each line starts with the case. A TIMEOUT is an answer too: the call never came back.
'use strict';

const { app, BrowserWindow, WebContentsView, session } = require('electron');
const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const arg = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; };
const CASE = arg('case') || 'all';
const KEEP = arg('keep');
// The work runs in a second start of this file, over a folder the first one made: Chromium holds its files until its
// process is gone, so only the first can remove them, and `cookies` needs a restart anyway.
const DATA = arg('data');
const AFTER_RESTART = process.argv.includes('--after-restart');
const CASES = ['layers', 'background', 'ask', 'worker', 'cookies'];

if (!DATA) {
  const run = CASE === 'all' ? CASES : [CASE];
  if (!CASES.includes(run[0])) { console.error(`unknown case "${CASE}": ${CASES.join(', ')} or all`); process.exit(1); }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-browser-view-'));
  const start = (c, ...more) => spawnSync(process.execPath, [__filename, `--data=${data}`, `--case=${c}`, ...more, ...(KEEP ? [`--keep=${path.resolve(KEEP)}`] : [])], { stdio: ['ignore', 'inherit', 'ignore'], timeout: 60000 }).status;
  console.log(`Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, ${process.platform}`);
  let failed = false;
  for (const c of run) {
    if (start(c) !== 0) { failed = true; console.log(`${c} | did not finish`); }
    if (c === 'cookies') start(c, '--after-restart');
  }
  try { fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { console.error(`left behind: ${data}`); }
  process.exit(failed ? 1 : 0);
}

app.setPath('userData', DATA);
// So that a covered window still paints and can be recorded. The app itself does not set this.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.on('window-all-closed', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const limit = (p, ms = 4000) => Promise.race([Promise.resolve(p).catch((e) => `ERROR ${e.message}`), sleep(ms).then(() => 'TIMEOUT')]);
const say = (name, ...parts) => console.log(`${name} | ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' | ')}`);

const PANE = { x: 100, y: 60, width: 700, height: 460 };
const APP_PAGE = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; background: #111118 }
  #pane { position: absolute; left: ${PANE.x}px; top: ${PANE.y}px; width: ${PANE.width}px; height: ${PANE.height}px; background: #333 0 0 / 100% 100% no-repeat }
  #menu { position: fixed; left: 250px; top: 150px; width: 240px; height: 200px; background: #f0f; z-index: 9999 }
  webview { position: absolute; inset: 0; width: 100%; height: 100% }
</style><div id="pane"></div><script>
  const pane = document.getElementById('pane');
  function menu(on) { document.getElementById('menu')?.remove(); if (on) { const d = document.createElement('div'); d.id = 'menu'; document.body.appendChild(d); } }
</script>`;

const hits = [];
let port = 0;
const LOCAL = () => `http://localhost:${port}`;
const OTHER = () => `http://127.0.0.1:${port}`;

function serve() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      hits.push({ host: String(req.headers.host).split(':')[0], what: `${req.method} ${req.url}${body ? ` ${body}` : ''}` });
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.url === '/app') return res.end(APP_PAGE);
      if (req.url === '/sw.js') { res.setHeader('content-type', 'text/javascript'); return res.end(`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(clients.claim()));self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(new Response('<p>from the worker</p>',{headers:{'content-type':'text/html'}}))})`); }
      if (req.url === '/redirect') { res.writeHead(302, { location: `${OTHER()}/target` }); return res.end(); }
      if (req.url === '/login') res.setHeader('set-cookie', ['dated=1; Max-Age=86400', 'session-only=1']);
      return res.end(`<!doctype html><title>page</title><body style="margin:0;background:rgb(0,200,0)"><p>${req.url.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>
        <button id="b" onclick="window.n=(window.n||0)+1;console.log('clicked')">Go</button><input id="i" aria-label="Name">
        <a id="link" href="${OTHER()}/link">link</a> <a id="redirect" href="/redirect">redirect</a>
        <form method="post" action="${OTHER()}/form"><input type="hidden" name="a" value="42"><button id="form">Send</button></form>`);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
}

// A page driven over the DevTools protocol. Without the focus emulation a click arrives only in a view that is shown.
async function makePage(partition, url, place) {
  const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = view.webContents;
  if (place) place(view);
  const loaded = await limit(wc.loadURL(url).then(() => 'loaded'));
  wc.debugger.attach('1.3');
  const page = { view, wc, loaded, log: [] };
  wc.debugger.on('message', (_e, method, p) => { if (method === 'Runtime.consoleAPICalled') page.log.push(p.args.map((a) => a.value).join(' ')); });
  page.cdp = (method, params) => limit(wc.debugger.sendCommand(method, params || {}), 3000);
  page.js = async (expression) => { const r = await page.cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return r && r.result ? r.result.value : r; };
  page.click = async (id) => {
    const at = await page.js(`(r => [r.x + r.width / 2, r.y + r.height / 2])(document.getElementById('${id}').getBoundingClientRect())`);
    if (!Array.isArray(at)) return;
    await sleep(300);   // a click that arrives before the page has drawn its first frame is lost
    for (const type of ['mousePressed', 'mouseReleased']) await page.cdp('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 });
  };
  await page.cdp('Page.enable');
  await page.cdp('Runtime.enable');
  await page.cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  return page;
}

async function appWindow(options) {
  const win = new BrowserWindow({ width: 900, height: 600, useContentSize: true, frame: false, ...options });
  await win.loadURL(`${LOCAL()}/app`);
  if (!options || options.show !== false) win.showInactive();
  return win;
}

const inside = (win, bounds = PANE) => (view) => { win.contentView.addChildView(view); view.setBounds(bounds); };

async function layers() {
  const win = await appWindow({ webPreferences: { webviewTag: true } });
  const ui = (x) => limit(win.webContents.executeJavaScript(x, true));
  const camera = await appWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  const word = ([r, g, b]) => (r > 200 && b > 200 && g < 80 ? 'menu' : g > 150 && r < 80 && b < 80 ? 'page' : `rgb(${r},${g},${b})`);
  // A new stream for every picture: a held one keeps showing its first frame.
  const look = async (name) => {
    await sleep(500);
    const r = await limit(camera.webContents.executeJavaScript(`(async () => {
      const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: ${JSON.stringify(win.getMediaSourceId())} } } });
      const v = document.createElement('video'); v.srcObject = s; await v.play(); await new Promise((r) => setTimeout(r, 500));
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
      const g = c.getContext('2d'); g.drawImage(v, 0, 0); s.getTracks().forEach((t) => t.stop());
      const k = c.width / 900; const at = (x, y) => [...g.getImageData(x * k | 0, y * k | 0, 1, 1).data].slice(0, 3);
      return { menu: at(370, 300), pane: at(600, 480), png: c.toDataURL('image/png') };
    })()`, true), 8000);
    if (!r || !r.png) { say('layers', name, String(r)); return; }
    if (KEEP) { fs.mkdirSync(KEEP, { recursive: true }); fs.writeFileSync(path.join(KEEP, `${name.replace(/\W+/g, '-')}.png`), Buffer.from(r.png.split(',')[1], 'base64')); }
    say('layers', name, `where the menu is: ${word(r.menu)}`, `rest of the pane: ${word(r.pane)}`);
  };
  const page = await makePage('layers', `${LOCAL()}/shown`, inside(win));
  await look('view');
  await ui('menu(true)');
  await look('menu over the view');
  const freeze = async () => {
    const t = Date.now();
    const img = await page.wc.capturePage();
    const url = `data:image/jpeg;base64,${img.toJPEG(85).toString('base64')}`;
    await ui(`(async () => { const i = new Image(); i.src = ${JSON.stringify(url)}; await i.decode(); pane.style.backgroundImage = 'url(' + i.src + ')'; })()`);
    page.view.setVisible(false);
    return Date.now() - t;
  };
  await limit(freeze());
  await look('menu over a picture of the page');
  await page.js('window.ticks = 0; setInterval(() => { window.ticks++; }, 50); 1');
  await sleep(1000);
  say('layers', 'the page runs on behind the picture', `${await page.js('window.ticks')} of about 20 ticks`);
  await ui('menu(false)');
  const times = [];
  for (let i = 0; i < 12; i++) { page.view.setVisible(true); await sleep(80); times.push(await limit(freeze())); }
  say('layers', 'putting the picture in place, ms', times.join(' '));
  win.contentView.removeChildView(page.view);
  await ui(`(() => { pane.style.backgroundImage = ''; const w = document.createElement('webview'); w.src = '${LOCAL()}/webview'; pane.appendChild(w); menu(true); })()`);
  await sleep(1200);
  await look('menu over a webview');
  page.wc.close(); win.destroy(); camera.destroy();
}

async function background() {
  const win = await appWindow();
  const hidden = await appWindow({ show: false });
  const places = {
    'in no window': null,
    'in the window, setVisible(false)': (v) => { inside(win)(v); v.setVisible(false); },
    'in the window, beyond its edge': inside(win, { ...PANE, x: -5000 }),
    'in a hidden window': inside(hidden),
    'in a minimized window': (v) => { inside(win)(v); win.minimize(); },
    'shown': inside(win),
  };
  for (const [name, place] of Object.entries(places)) {
    if (win.isMinimized()) win.restore();
    const page = await makePage('background', `${LOCAL()}/page`, place);
    await page.click('b');
    await page.click('i');
    await page.cdp('Input.insertText', { text: 'hello' });
    const typed = await page.js('document.getElementById("i").value');
    const image = await limit(page.wc.capturePage(), 3000);
    const viaCdp = await page.cdp('Page.captureScreenshot', { format: 'png' });
    say('background', name, `clicks ${await page.js('window.n || 0')}`, `typed "${typed}"`, `console ${JSON.stringify(page.log)}`,
      `capturePage ${image && image.getSize ? (image.isEmpty() ? 'empty' : 'ok') : image}`, `Page.captureScreenshot ${viaCdp && viaCdp.data ? 'ok' : viaCdp}`);
    if (name === 'shown') {
      say('background', 'the page can reach', { api: await page.js('typeof window.api'), require: await page.js('typeof require') });
      await page.js(`location.href = 'file:///'; 1`);
      await sleep(400);
      say('background', 'after the page asked for file:///', page.wc.getURL().replace(/:\d+/, ''));
      await page.js('window.kept = 7');
      const second = await appWindow();
      win.contentView.removeChildView(page.view);
      inside(second)(page.view);
      await sleep(300);
      const moved = await page.js('window.kept');
      second.destroy();
      await sleep(300);
      say('background', 'state kept', `after a move ${moved}`, `after that window closed ${page.wc.isDestroyed() ? 'page gone' : await page.js('window.kept')}`);
      say('background', 'memory, MB', app.getAppMetrics().filter((m) => m.pid === page.wc.getOSProcessId()).map((m) => Math.round(m.memory.workingSetSize / 1024)).join());
    }
    page.wc.close();
  }
  win.destroy(); hidden.destroy();
}

async function ask() {
  const host = await appWindow({ show: false });
  const page = await makePage('ask', `${LOCAL()}/start`, inside(host));
  const isLocal = (u) => { try { return new URL(u).hostname === 'localhost'; } catch { return false; } };
  const ANSWER_MS = 600;
  let way = 'request';
  let allow = true;
  let asked = [];
  page.wc.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, done) => {
    if (way === 'event' || d.resourceType !== 'mainFrame' || isLocal(d.url)) return done({});
    asked.push(new URL(d.url).pathname);
    setTimeout(() => { if (!allow && way === 'stop') page.wc.stop(); done({ cancel: !allow }); }, ANSWER_MS);
  });
  const refuseThenAsk = (e) => {
    if (way !== 'event' || !e.isMainFrame || isLocal(e.url)) return;
    e.preventDefault();
    const { url } = e;
    asked.push(new URL(url).pathname);
    setTimeout(() => { if (allow) page.wc.loadURL(url).catch(() => {}); }, ANSWER_MS);
  };
  page.wc.on('will-frame-navigate', refuseThenAsk);
  page.wc.on('will-redirect', refuseThenAsk);
  const others = () => hits.filter((h) => h.host === '127.0.0.1').map((h) => h.what);
  for (way of ['request', 'stop', 'event']) for (const start of ['link', 'redirect', 'form', 'Page.navigate']) for (allow of [true, false]) {
    await limit(page.wc.loadURL(`${LOCAL()}/start`));
    hits.length = 0;
    asked = [];
    if (start === 'Page.navigate') page.wc.debugger.sendCommand('Page.navigate', { url: `${OTHER()}/agent` }).catch(() => {});
    else await page.click(start);
    await sleep(ANSWER_MS / 2);
    const early = others().length;
    await sleep(ANSWER_MS + 300);
    const left = await page.js('(document.querySelector("p") || {}).textContent || "(empty)"');
    say('ask', way, start, allow ? 'allow' : 'deny', `asked ${asked.join() || 'nothing'}`, `requests before the answer ${early}`, `then ${others().join() || 'none'}`, `on screen ${left}`);
  }
  page.wc.close(); host.destroy();
}

async function worker() {
  const host = await appWindow({ show: false });
  const page = await makePage('worker', `${OTHER()}/start`, inside(host));
  say('worker', 'registered', String(await page.js("navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => 'yes')")));
  await sleep(500);
  await limit(page.wc.loadURL(`${LOCAL()}/start`));
  const seen = [];
  page.wc.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, done) => {
    const other = d.resourceType === 'mainFrame' && new URL(d.url).hostname === '127.0.0.1';
    if (other) { seen.push(new URL(d.url).pathname); page.wc.stop(); }
    done({ cancel: other });
  });
  for (const bypass of [false, true]) {
    await page.cdp('Network.enable');
    await page.cdp('Network.setBypassServiceWorker', { bypass });
    await limit(page.wc.loadURL(`${LOCAL()}/start`));
    seen.length = 0;
    await page.click('link');
    await sleep(1200);
    say('worker', `a link to it, every other address refused, bypass ${bypass}`, `the hook saw ${seen.join() || 'nothing'}`, `on screen ${await page.js('(document.querySelector("p") || {}).textContent || "(empty)"')}`);
  }
  page.wc.close(); host.destroy();
}

const cookieNames = async (partition) => (await session.fromPartition(partition).cookies.get({})).map((c) => c.name).sort().join(', ') || 'none';

async function cookies() {
  const host = await appWindow({ show: false });
  const page = await makePage('persist:cookies', `${LOCAL()}/login`, inside(host));
  await page.wc.session.cookies.flushStore();
  say('cookies', 'before the restart', await cookieNames('persist:cookies'));
  say('cookies', 'another project', await cookieNames('persist:another'));
  page.wc.close(); host.destroy();
}

app.whenReady().then(async () => {
  if (AFTER_RESTART) { say('cookies', 'after the restart', await cookieNames('persist:cookies')); return; }
  await serve();
  await { layers, background, ask, worker, cookies }[CASE]();
}).then(() => app.exit(0), (e) => { console.log(`${CASE} | ${e.message}`); app.exit(1); });
