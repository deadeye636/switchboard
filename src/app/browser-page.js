'use strict';
// One page of the built-in browser, driven over the DevTools protocol (#952, spec 52 "The tools").
//
// Electron-free: `send(method, params)` and `onEvent(fn)` are the debugger's, `capture()` answers a picture as
// `{ data, width, height }` (base64 PNG), `isLoading()` says whether a navigation runs, `at()` where the page is. What a page says is
// data here: it is cut, never interpreted. A page can also refuse to answer (a loop, a promise that never settles), so every
// command has a deadline, and where the page is comes from the browser, never from the page.
//
// Two measured facts shape it (scripts/measure-browser-view.js): input arrives in a page that is not shown only with the
// focus emulation on, and a click sent before the page has drawn its first frame is lost, so every action settles first.

const LIMITS = { snapshot: 40000, text: 20000, log: 200, network: 300, line: 500, evalMs: 10000, sendMs: 15000 };
const FIRST_FRAME_MS = 300;

const USABLE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem', 'listbox', 'gridcell']);
// Roles that only group: shown when they carry a name, otherwise their children move up.
const PLAIN = new Set(['RootWebArea', 'generic', 'none', 'presentation', 'group', 'paragraph', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Section', 'div']);

const KEYS = {
  Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, ' '], ArrowLeft: [37], ArrowUp: [38],
  ArrowRight: [39], ArrowDown: [40], Home: [36], End: [35], PageUp: [33], PageDown: [34],
};
const MODIFIERS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };

/** An error whose sentence is for the model. */
class PageError extends Error {}

const SILENT = 'The page did not answer in time. It may be busy; try again or use browserClose.';
const STALE = 'That element is not on the page any more. Take a new browserSnapshot and use a ref from it.';

function cut(text, max) {
  const s = String(text);
  return s.length <= max ? s : `${s.slice(0, max)}\n[cut: ${s.length - max} more characters]`;
}

const oneLine = (v, max) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max)}…` : s; };

/** The accessibility tree as indented lines. `refOf(backendNodeId)` hands out the ref of an element that can be used. */
function renderTree(nodes, refOf) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const lines = [];
  const prop = (n, name) => { const p = (n.properties || []).find((x) => x.name === name); return p && p.value ? p.value.value : undefined; };
  const seen = new Set();
  const walk = (n, depth, parentName) => {
    if (!n || seen.has(n.nodeId)) return;
    seen.add(n.nodeId);
    const role = n.role ? String(n.role.value) : '';
    const name = oneLine(n.name && n.name.value, 200);
    const kids = (n.childIds || []).map((id) => byId.get(id));
    let next = depth;
    if (role === 'InlineTextBox') return;
    if (!n.ignored && role === 'StaticText') {
      if (name && name !== parentName) lines.push(`${'  '.repeat(depth)}- text: ${name}`);
      return;
    }
    const usable = USABLE.has(role) || (prop(n, 'focusable') === true && role !== 'RootWebArea');
    if (!n.ignored && (usable || (name && !PLAIN.has(role)) || (role && !PLAIN.has(role) && ['heading', 'list', 'listitem', 'table', 'row', 'cell', 'dialog', 'alert', 'navigation', 'main', 'form', 'image', 'img'].includes(role)))) {
      const marks = [];
      const level = prop(n, 'level');
      if (level) marks.push(`level ${level}`);
      for (const state of ['checked', 'pressed', 'selected', 'expanded', 'disabled', 'required', 'focused']) {
        const v = prop(n, state);
        if (v === true || v === 'true') marks.push(state);
        else if (v === 'mixed') marks.push(`${state}: mixed`);
      }
      const value = n.value && n.value.value !== undefined && n.value.value !== '' ? ` = ${JSON.stringify(oneLine(n.value.value, 200))}` : '';
      const ref = usable && n.backendDOMNodeId ? ` [ref=${refOf(n.backendDOMNodeId)}]` : '';
      lines.push(`${'  '.repeat(depth)}- ${role}${name ? ` ${JSON.stringify(name)}` : ''}${value}${marks.length ? ` (${marks.join(', ')})` : ''}${ref}`);
      next = depth + 1;
    }
    for (const k of kids) walk(k, next, name || parentName);
  };
  for (const n of nodes) if (!n.parentId) walk(n, 0, '');
  return lines.join('\n');
}

function createPage({ send: raw, onEvent, capture, at = () => ({ url: '', title: '' }), isLoading = () => false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  /** One command with its deadline. A connection that is gone rejects by itself. */
  function send(method, params, ms = LIMITS.sendMs) {
    let timer;
    const late = new Promise((_r, reject) => { timer = setTimeout(() => reject(new PageError(SILENT)), ms); });
    return Promise.race([(async () => raw(method, params))(), late]).finally(() => clearTimeout(timer));
  }

  let refs = new Map(); // ref -> backendNodeId, of the last snapshot
  const log = [];
  const network = [];
  const requests = new Map();
  const keep = (list, item, max) => { list.push(item); if (list.length > max) list.splice(0, list.length - max); };

  onEvent((method, p) => {
    if (method === 'Runtime.consoleAPICalled') {
      keep(log, `${p.type}: ${oneLine((p.args || []).map((a) => (a.value !== undefined ? (typeof a.value === 'object' ? JSON.stringify(a.value) : a.value) : a.description || a.type)).join(' '), LIMITS.line)}`, LIMITS.log);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      keep(log, `exception: ${oneLine((d.exception && d.exception.description) || d.text, LIMITS.line)}`, LIMITS.log);
    } else if (method === 'Page.javascriptDialogOpening') {
      // A dialog stops the page and every further call. An alert is confirmed, a question answered with no.
      const yes = p.type === 'alert' || p.type === 'beforeunload';
      keep(log, `${p.type} dialog, ${yes ? 'confirmed' : 'answered with no'}: ${oneLine(p.message, LIMITS.line)}`, LIMITS.log);
      Promise.resolve(send('Page.handleJavaScriptDialog', { accept: yes })).catch(() => {});
    } else if (method === 'Network.requestWillBeSent') {
      if (p.redirectResponse && requests.has(p.requestId)) requests.get(p.requestId).status = String(p.redirectResponse.status);
      const item = { method: p.request.method, url: oneLine(p.request.url, LIMITS.line), type: p.type || '', status: 'pending' };
      requests.set(p.requestId, item);
      keep(network, item, LIMITS.network);
    } else if (method === 'Network.responseReceived') {
      const item = requests.get(p.requestId);
      if (item) item.status = String(p.response.status);
    } else if (method === 'Network.loadingFailed' || method === 'Network.loadingFinished') {
      const item = requests.get(p.requestId);
      if (item && method === 'Network.loadingFailed') item.status = `failed: ${p.blockedReason || p.errorText || 'unknown'}`;
      requests.delete(p.requestId);
    } else if (method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) refs = new Map();
  });

  async function start() {
    for (const domain of ['Page', 'Runtime', 'Network', 'DOM', 'Accessibility']) await send(`${domain}.enable`, {});
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // A service worker answers a navigation before the guard sees it (measured), so a site allowed once could open again unasked.
    await send('Network.setBypassServiceWorker', { bypass: true });
    // Neither may open a window of the system over the app: a file field stays empty, print() does nothing.
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.print = () => {};' });
  }

  /** Until nothing loads and the page has had time for a frame; a page that never stops loading does not hold the call. */
  async function settle(maxMs = 5000) {
    await sleep(FIRST_FRAME_MS);
    const end = now() + maxMs;
    while (isLoading() && now() < end) await sleep(100);
  }

  async function evaluate(expression, extra, ms) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...extra }, ms);
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new PageError(cut(oneLine((d.exception && d.exception.description) || d.text, LIMITS.line), LIMITS.line));
    }
    return r && r.result ? r.result : {};
  }

  function where() {
    const { url, title } = at();
    return { url: oneLine(url, LIMITS.line), title: oneLine(title, 200) };
  }

  async function snapshot() {
    await settle();
    const tree = await send('Accessibility.getFullAXTree', {});
    refs = new Map();
    const text = renderTree((tree && tree.nodes) || [], (id) => { const ref = `e${refs.size + 1}`; refs.set(ref, id); return ref; });
    return { ...where(), text: cut(text || '(the page is empty)', LIMITS.snapshot) };
  }

  function nodeOf(ref) {
    const id = refs.get(String(ref || '').trim());
    if (!id) throw new PageError(STALE);
    return id;
  }

  async function click(ref) {
    const backendNodeId = nodeOf(ref);
    await settle();
    let quad;
    try { await send('DOM.describeNode', { backendNodeId }); } catch (err) { throw err instanceof PageError ? err : new PageError(STALE); }
    try {
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
      const r = await send('DOM.getContentQuads', { backendNodeId });
      quad = r && r.quads && r.quads[0];
    } catch { /* it is there and has no box */ }
    if (!quad) throw new PageError('That element has no place on the page: it is hidden, empty or an entry of a choice list (use browserType on the list).');
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await settle();
  }

  // Runs in the page. Answers what kind of field it is; a choice list is set here, a text field is emptied by selecting it.
  const PREPARE = `function (text) {
    const el = this;
    if (el.disabled || el.readOnly) return 'locked';
    if (el instanceof HTMLSelectElement) {
      const want = String(text).trim().toLowerCase();
      const o = [...el.options].find((o) => o.text.trim().toLowerCase() === want) || [...el.options].find((o) => o.value.toLowerCase() === want);
      if (!o) return 'no-option';
      el.value = o.value;
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'picked';
    }
    el.focus();
    if (typeof el.select === 'function') { el.select(); return 'text'; }
    if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 'text'; }
    return 'no-field';
  }`;

  async function type(ref, text, { submit = false } = {}) {
    const backendNodeId = nodeOf(ref);
    await settle();
    let how;
    try {
      const node = await send('DOM.resolveNode', { backendNodeId });
      const r = await send('Runtime.callFunctionOn', { objectId: node.object.objectId, functionDeclaration: PREPARE, arguments: [{ value: text }], returnByValue: true });
      how = r && r.result && r.result.value;
    } catch (err) { throw err instanceof PageError ? err : new PageError(STALE); }
    if (how === 'locked') throw new PageError('That field is disabled or read-only.');
    if (how === 'no-option') throw new PageError('That list has no such option.');
    if (how === 'no-field') throw new PageError('That element takes no text.');
    if (how === 'text') {
      if (text === '') await key('Delete');
      else await send('Input.insertText', { text });
    }
    if (submit) await key('Enter');
    await settle();
  }

  async function key(combo) {
    const parts = String(combo).split('+').map((p) => p.trim()).filter(Boolean);
    const name = String(combo).trim() === '+' ? '+' : parts.pop();
    let modifiers = 0;
    for (const p of parts) { if (!MODIFIERS[p]) throw new PageError(`Unknown key "${oneLine(combo, 40)}".`); modifiers |= MODIFIERS[p]; }
    let event;
    if (KEYS[name]) event = { key: name === 'Space' ? ' ' : name, code: name, windowsVirtualKeyCode: KEYS[name][0], text: KEYS[name][1] };
    else if (/^F([1-9]|1[0-2])$/.test(name)) event = { key: name, code: name, windowsVirtualKeyCode: 111 + Number(name.slice(1)) };
    else if (name && [...name].length === 1) event = { key: name, windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0), text: name };
    else throw new PageError(`Unknown key "${oneLine(combo, 40)}".`);
    if (modifiers & ~MODIFIERS.Shift) delete event.text;
    await send('Input.dispatchKeyEvent', { type: event.text ? 'keyDown' : 'rawKeyDown', modifiers, ...event });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...event, text: undefined });
  }

  /** Until `text` is on the page, or for `seconds`. -> whether the text was found (true without one). */
  async function wait({ text, seconds }) {
    const end = now() + Math.min(Math.max(seconds || 10, 0), 30) * 1000;
    if (!text) { while (now() < end) await sleep(Math.min(250, end - now())); return true; }
    const probe = `(document.body ? document.body.innerText : '').includes(${JSON.stringify(text)})`;
    for (;;) {
      const r = await evaluate(probe).catch(() => ({}));
      if (r.value === true) return true;
      if (now() >= end) return false;
      await sleep(250);
    }
  }

  async function run(script) {
    let r;
    // The protocol's own `timeout` ends a loop but does not cover a promise, so main keeps the time as well.
    try { r = await evaluate(script, { userGesture: true, timeout: LIMITS.evalMs }, LIMITS.evalMs + 500); } catch (err) {
      if (err.message === SILENT) throw new PageError('The script did not finish within 10 seconds.');
      throw err;
    }
    if (r.type === 'undefined') return 'undefined';
    return cut(r.value !== undefined ? JSON.stringify(r.value) : r.description || r.type || 'undefined', LIMITS.text);
  }

  async function screenshot() {
    await settle();
    const pic = await capture();
    if (!pic || !pic.data) throw new PageError('The page could not be photographed. Try again.');
    return pic;
  }

  const lines = (list, format) => (list.length ? cut(list.map(format).join('\n'), LIMITS.text) : '(nothing yet)');
  return {
    start, settle, where, snapshot, click, type, wait, run, screenshot,
    press: async (combo) => { await settle(); await key(combo); await settle(); },
    consoleText: () => lines(log, (l) => l),
    networkText: () => lines(network, (n) => `${n.status} ${n.method} ${n.url}${n.type ? ` (${n.type})` : ''}`),
    /** What a ref is called, for a message; never what is in it. */
    hasRef: (ref) => refs.has(String(ref || '').trim()),
  };
}

module.exports = { createPage, PageError, renderTree, LIMITS, STALE };
