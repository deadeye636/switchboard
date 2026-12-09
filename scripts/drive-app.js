#!/usr/bin/env node
// scripts/drive-app.js — drive the running app from the command line (dev only).
//
// Electron speaks the same DevTools protocol Chrome does. Started with a debugging port, its renderer can
// be scripted from outside: click something, read what is on screen, take a picture. That is the missing
// half of "run it and look" — tests cannot see a sidebar, and an agent cannot click one.
//
//   1. Start the app with the port open:   npm run start:debug
//   2. Drive it:
//        node scripts/drive-app.js shot out.png            a screenshot of the window
//        node scripts/drive-app.js eval "<js>"             run JS in the renderer, print the result
//        node scripts/drive-app.js text "<selector>"       the text content of the first match
//        node scripts/drive-app.js click "<selector>"      a real mouse click at the first match
//        node scripts/drive-app.js clicktext "<sel>" "<s>" the same, at the first match whose text contains <s>
//        node scripts/drive-app.js count "<selector>"      how many match
//        node scripts/drive-app.js dims ["<sessionId>"]     the active terminal's geometry + renderer state
//        node scripts/drive-app.js console [seconds]       what the renderer logged, incl. failed loads
//
//   Any command takes --target=<substring> to address a SECOND window by title or URL — the pop-out
//   settings window, or a changes window (#277) — instead of the main one:
//        node scripts/drive-app.js --target=settings shot settings.png
//
// No dependency: Node 22 ships a global WebSocket, and CDP is JSON over one.
'use strict';

const fs = require('fs');

const PORT = process.env.SWITCHBOARD_DEBUG_PORT || 9222;
const ENDPOINT = `http://127.0.0.1:${PORT}`;

async function pageTarget(match) {
  let list;
  try {
    list = await (await fetch(`${ENDPOINT}/json/list`)).json();
  } catch {
    throw new Error(`no debugger on ${ENDPOINT} — start the app with: npm run start:debug`);
  }
  // The renderer, not a devtools window or a worker.
  const pages = list.filter(t => t.type === 'page' && !String(t.url).startsWith('devtools://'));
  if (!pages.length) throw new Error('the app is running, but it has no page target (still starting up?)');
  // The app is not one window: settings can pop out, and a changes window (#277) is its own page. With
  // several open, "the first page" is whichever Electron happens to list first — so a second window is
  // addressed by name: --target=settings, --target=changes.
  if (!match) return pages[0];
  const needle = String(match).toLowerCase();
  const hit = pages.find(t => `${t.title} ${t.url}`.toLowerCase().includes(needle));
  if (!hit) {
    const titles = pages.map(t => `"${t.title}"`).join(', ');
    throw new Error(`no window matching "${match}" — open pages: ${titles}`);
  }
  return hit;
}

// One CDP session: send commands, await their replies, subscribe to events, close.
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  const listeners = new Map();               // CDP method -> handlers
  let nextId = 1;

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('could not attach to the renderer')));
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id === undefined) {               // an event, not a reply to anything we asked
      for (const fn of listeners.get(msg.method) || []) fn(msg.params || {});
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else waiter.resolve(msg.result);
  });

  return {
    ready,
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { try { ws.close(); } catch { /* already gone */ } },
  };
}

// Evaluate an expression in the renderer and return its value. `await`-able expressions are awaited.
async function evaluate(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,          // some handlers refuse to run without one
  });
  if (res.exceptionDetails) {
    const e = res.exceptionDetails;
    throw new Error(`the renderer threw: ${e.exception?.description || e.text}`);
  }
  return res.result?.value;
}

// A selector, as a JS string literal — so a quote in it cannot break out.
const lit = (s) => JSON.stringify(String(s));

const COMMANDS = {
  async shot(cdp, [file = 'app.png']) {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return `wrote ${file}`;
  },

  async eval(cdp, [expression]) {
    if (!expression) throw new Error('eval needs an expression');
    return evaluate(cdp, expression);
  },

  async text(cdp, [selector]) {
    if (!selector) throw new Error('text needs a selector');
    return evaluate(cdp, `(() => {
      const el = document.querySelector(${lit(selector)});
      return el ? el.innerText : null;
    })()`);
  },

  async count(cdp, [selector]) {
    if (!selector) throw new Error('count needs a selector');
    return evaluate(cdp, `document.querySelectorAll(${lit(selector)}).length`);
  },

  async click(cdp, [selector]) {
    if (!selector) throw new Error('click needs a selector');
    return pointerClick(cdp, `document.querySelector(${lit(selector)})`, `'NOT FOUND: ' + ${lit(selector)}`);
  },

  // A REAL HTML5 drag from one element to a point inside another.
  //
  // Not the same thing as dispatching DragEvents from `eval`: a synthesised event carries a
  // DataTransfer nobody else can see, skips the drag controller, and happily "succeeds" against
  // handlers that a real mouse never reaches. That is how #309 shipped a tab drag that passed
  // scripted checks and did nothing under a real mouse — the terminal container's own drop handler
  // claimed the event first, which only a genuine drag reveals.
  //
  // Input.setInterceptDrags hands the native drag back as `Input.dragIntercepted`; we replay it as
  // dragEnter/dragOver/drop over the target point, so every listener sees exactly what it would see
  // from the mouse. `zone` picks the point inside the target: center (default), left, right, top,
  // bottom — the edge zones are what a split-on-drop UI keys off.
  async drag(cdp, [fromSel, toSel, zone = 'center']) {
    if (!fromSel || !toSel) throw new Error('drag needs <fromSelector> <toSelector> [zone]');
    const spots = { center: [0.5, 0.5], left: [0.05, 0.5], right: [0.95, 0.5], top: [0.5, 0.05], bottom: [0.5, 0.95] };
    const spot = spots[zone];
    if (!spot) throw new Error(`unknown zone "${zone}" — one of: ${Object.keys(spots).join(', ')}`);

    const geom = await evaluate(cdp, `(() => {
      const from = document.querySelector(${lit(fromSel)});
      const to = document.querySelector(${lit(toSel)});
      if (!from || !to) return null;
      const f = from.getBoundingClientRect(), t = to.getBoundingClientRect();
      return {
        fromX: f.left + f.width / 2, fromY: f.top + f.height / 2,
        toX: t.left + t.width * ${spot[0]}, toY: t.top + t.height * ${spot[1]},
      };
    })()`);
    if (!geom) return `NOT FOUND: ${fromSel} or ${toSel}`;

    let data = null;
    cdp.on('Input.dragIntercepted', (p) => { data = p.data; });
    await cdp.send('Input.setInterceptDrags', { enabled: true });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: geom.fromX, y: geom.fromY, button: 'left', clickCount: 1, buttons: 1 });
    for (const step of [4, 12, 30, 60]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: geom.fromX + step, y: geom.fromY + step, button: 'left', buttons: 1 });
      await new Promise(r => setTimeout(r, 30));
      if (data) break;
    }
    if (!data) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: geom.fromX, y: geom.fromY, button: 'left', buttons: 0 });
      await cdp.send('Input.setInterceptDrags', { enabled: false });
      return 'no drag started — is the source element draggable?';
    }

    const at = { data, x: geom.toX, y: geom.toY, modifiers: 0 };
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...at });
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...at });
    await new Promise(r => setTimeout(r, 60));
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...at });
    await cdp.send('Input.setInterceptDrags', { enabled: false });
    await new Promise(r => setTimeout(r, 200));
    return `dropped on ${zone} of ${toSel} — payload: ${(data.items || []).map(i => i.mimeType).join(', ') || '(none)'}`;
  },

  // What the renderer logged — including the loads that failed.
  //
  // `shot` shows you a blank window; this shows you WHY it is blank. The renderer has no modules and no
  // bundler, so a mistyped `<script src>` is not an error anyone sees: the page just quietly lacks a
  // global, and the first thing to touch it throws somewhere else entirely. `Log.entryAdded` carries the
  // 404 itself ("Failed to load resource: net::ERR_FILE_NOT_FOUND file:///…/xterm.js") — the one line
  // that names the actual culprit.
  //
  // Both domains are needed, and each replays its own half. Measured against a running app rather than
  // read off the protocol docs, because the docs only promise the buffering for `Log`:
  //
  //   fire console.error, wait 1s, then attach fresh with ONE domain:
  //     Runtime.enable only  ->  Runtime.consoleAPICalled  (the error arrives)
  //     Log.enable only      ->  nothing
  //
  // So `Runtime` carries console + exceptions and DOES replay them, while `Log` carries the failed loads
  // (net::ERR_FILE_NOT_FOUND). Attaching seconds after the window opened still sees startup errors.
  async console(cdp, [seconds = '2']) {
    const out = [];

    cdp.on('Runtime.consoleAPICalled', ({ type, args = [] }) => {
      const text = args.map(a => a.value ?? a.description ?? a.unserializableValue ?? a.type).join(' ');
      out.push(`${String(type).toUpperCase()}  ${text}`);
    });
    cdp.on('Runtime.exceptionThrown', ({ exceptionDetails = {} }) => {
      out.push(`THROWN  ${exceptionDetails.exception?.description || exceptionDetails.text}`);
    });
    cdp.on('Log.entryAdded', ({ entry = {} }) => {
      const where = entry.url ? `  <- ${entry.url}` : '';
      out.push(`${String(entry.level).toUpperCase()}  ${entry.text}${where}`);
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await new Promise(r => setTimeout(r, Math.max(0, Number(seconds) || 2) * 1000));

    // Silence is the pass condition, so say so out loud rather than printing nothing.
    return out.length ? out.join('\n') : '(no console output, no failed loads)';
  },

  // Terminal geometry — the numbers a screenshot cannot assert.
  //
  // `shot` shows a terminal that looks fine; this says whether it actually is. A render regression
  // that throws nothing — a clipped bottom row (#59/#81), wrong cols/rows after a fit, cell-metric
  // drift after a WebGL->DOM switch, a dead WebGL context — is invisible to `console` and only
  // catchable by eye on a PNG. These numbers turn each into a diff. The renderer paints WebGL into
  // <canvas> layers and the DOM renderer does not, so `webglAddon` set with `webglCanvas: 0` is a
  // dead/torn-down context. Optional arg pins a session id; default is the active terminal.
  async dims(cdp, [sessionId]) {
    const idExpr = sessionId ? lit(sessionId) : 'activeSessionId';
    return evaluate(cdp, `(() => {
      if (typeof openSessions === 'undefined') return { error: 'terminal-manager not loaded yet' };
      const id = ${idExpr};
      const entry = openSessions.get(id);
      if (!entry) return { error: 'no open terminal for id=' + id, active: activeSessionId, open: openSessions.size };
      const t = entry.terminal;
      const cell = t._core?._renderService?.dimensions?.css?.cell || {};
      const round2 = (n) => Math.round((n || 0) * 100) / 100;
      return {
        sessionId: id,
        cols: t.cols,
        rows: t.rows,
        cellW: round2(cell.width),
        cellH: round2(cell.height),
        webglAddon: !!entry.webglAddon,
        webglCanvas: t.element ? t.element.querySelectorAll('canvas').length : 0,
        dpr: window.devicePixelRatio || 1,
      };
    })()`);
  },

  // The one that matters in a list: "the row that says X, and the button in it".
  async clicktext(cdp, [selector, needle]) {
    if (!selector || !needle) throw new Error('clicktext needs a selector and a string');
    return pointerClick(cdp,
      `[...document.querySelectorAll(${lit(selector)})].find(e => (e.innerText || '').includes(${lit(needle)}))`,
      `'NOT FOUND: ' + document.querySelectorAll(${lit(selector)}).length + ' candidates, none containing ' + ${lit(needle)}`);
  },
};

// A REAL click: the mouse moves to the element's centre, presses and releases there through CDP (#682).
//
// `el.click()` dispatches one synthetic `click` and nothing else. A control that acts on `mousedown` or
// `pointerdown` never sees it — the command palette's rows run on `mousedown` — and the command still
// printed `clicked:`, so a click test reported an interaction that had not happened and the app looked
// broken where only the tool was. The same lesson `drag` above was built on: a synthesised event is not an
// interaction.
//
// A real press lands on whatever is TOPMOST at that point, which is the honest answer and also a new way to
// miss: an overlay, a tooltip or a closed menu's backdrop over the element takes the click instead. So the
// point is hit-tested first and the command says what is in the way rather than pressing on it.
// `locate` is an expression that yields the element or nothing; `missing` yields the message for nothing.
async function pointerClick(cdp, locate, missing) {
  // The pointer is moved onto the spot BEFORE the hit-test, as a real mouse would be: a control shown only on
  // hover (a diff review's Accept and Reject, `.fp-body:hover ~ .fp-actions`) is otherwise read as covered.
  const aim = await evaluate(cdp, `(() => {
    const el = ${locate};
    if (!el) return { error: ${missing} };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!aim || aim.error) return aim ? aim.error : 'NOT FOUND';
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: aim.x, y: aim.y, button: 'none', buttons: 0 });
  // Two frames, so a :hover rule has been applied before the hit-test reads the layout. A covered or hidden window runs
  // no frames at all (docs/ai/driving-the-app.md), so a short timer ends the wait there; the hit-test still reads styles.
  await evaluate(cdp, 'new Promise((r) => { setTimeout(() => r(true), 150); requestAnimationFrame(() => requestAnimationFrame(() => r(true))); })');
  const spot = await evaluate(cdp, `(() => {
    const el = ${locate};
    if (!el) return { error: ${missing} };
    const r = el.getBoundingClientRect();
    // getAttribute, not className: on an SVG element className is an object, not the class string.
    const classesOf = (n) => (n.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean);
    const named = (n) => n.id ? '#' + n.id : (classesOf(n).length ? '.' + classesOf(n).join('.') : n.tagName);
    const label = (el.innerText || el.title || named(el)).toString().slice(0, 60) + (el.disabled ? ' (disabled)' : '');
    if (r.width === 0 || r.height === 0) return { error: 'NOT VISIBLE (zero size): ' + label };
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    if (!top) return { error: 'NOT VISIBLE (outside the window): ' + label };
    // An element with pointer-events:none (an icon inside a button) passes the press to what holds it.
    const passesThrough = getComputedStyle(el).pointerEvents === 'none' && top.contains(el);
    if (top !== el && !el.contains(top) && !passesThrough) {
      return { error: 'COVERED by ' + named(top) + ' — a real click would land there, not on: ' + label };
    }
    // Said in the result: the press reached the holder, and only that, so a disabled bar's button whose
    // pointer-events are switched off must not read as a plain success.
    if (passesThrough && top !== el) return { x, y, label, landed: named(top) };
    return { x, y, label };
  })()`);
  if (!spot || spot.error) return spot ? spot.error : 'NOT FOUND';
  const at = { x: spot.x, y: spot.y, button: 'left', clickCount: 1 };
  if (spot.x !== aim.x || spot.y !== aim.y) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.x, y: spot.y, button: 'none', buttons: 0 });
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, buttons: 0 });
  if (spot.landed) return `clicked through (pointer-events:none, the press landed on ${spot.landed}): ${spot.label}`;
  return 'clicked: ' + spot.label;
}

async function main() {
  const argv = process.argv.slice(2);
  // --target=<substring> picks a window by title or URL; without it, the first page (the main window).
  const targetArg = argv.find(a => a.startsWith('--target='));
  const [command, ...args] = argv.filter(a => a !== targetArg);
  const run = COMMANDS[command];
  if (!run) {
    console.error(`usage: node scripts/drive-app.js [--target=<window>] <${Object.keys(COMMANDS).join('|')}> [args]`);
    process.exit(2);
  }

  const target = await pageTarget(targetArg ? targetArg.slice('--target='.length) : null);
  const cdp = connect(target.webSocketDebuggerUrl);
  await cdp.ready;
  try {
    const out = await run(cdp, args);
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  } finally {
    cdp.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
