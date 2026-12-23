'use strict';
// #952 (spec 52): one page over a faked DevTools connection, the tool group over a faked browser, and the wording in the flow.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage, renderTree, STALE } = require('../src/app/browser-page');
const { run, BROWSER_TOOL_NAMES } = require('../src/servers/browser-tools');
const { appToolStep } = require('../src/backends/flow-app-tools');
const { withAppEvents } = require('../src/app/flow-app-events');

const node = (nodeId, role, name, extra = {}) => ({ nodeId, role: { value: role }, name: { value: name }, childIds: [], backendDOMNodeId: Number(nodeId) * 10, ...extra });
const TREE = [
  node('1', 'RootWebArea', 'Shop', { childIds: ['2', '3', '4', '6'] }),
  node('2', 'heading', 'Shop', { parentId: '1', childIds: ['5'], properties: [{ name: 'level', value: { value: 1 } }] }),
  node('3', 'button', 'Buy', { parentId: '1', properties: [{ name: 'disabled', value: { value: true } }] }),
  node('4', 'generic', '', { parentId: '1', childIds: ['7'] }),
  node('5', 'StaticText', 'Shop', { parentId: '2' }),
  node('6', 'StaticText', 'Free   delivery', { parentId: '1' }),
  node('7', 'textbox', 'Name', { parentId: '4', value: { value: 'Ann' } }),
];

test('the tree is indented text, usable elements carry a ref, a repeated text is said once', () => {
  let n = 0;
  assert.equal(renderTree(TREE, () => `e${++n}`), ['- heading "Shop" (level 1)', '- button "Buy" (disabled) [ref=e1]', '- textbox "Name" = "Ann" [ref=e2]', '- text: Free delivery'].join('\n'));
});

function fake(answers = {}) {
  const sent = [];
  let emit;
  const page = createPage({
    send: async (method, params) => {
      sent.push([method, params]);
      const a = answers[method];
      if (a) return typeof a === 'function' ? a(params) : a;
      if (method === 'Accessibility.getFullAXTree') return { nodes: TREE };
      if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 10, 0, 10, 20, 0, 20]] };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'o' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'text' } };
      if (method === 'Runtime.evaluate') return { result: { type: 'string', value: '["http://localhost/","Shop"]' } };
      return {};
    },
    onEvent: (fn) => { emit = fn; }, at: () => ({ url: 'http://localhost/', title: 'Shop' }), capture: async () => null, sleep: async () => {},
  });
  return { page, sent, emit: (m, p) => emit(m, p), of: (m) => sent.filter(([x]) => x === m).map(([, p]) => p) };
}

test('a click goes to the middle of the element behind the ref, and an old ref is refused', async () => {
  const h = fake();
  await h.page.snapshot();
  await h.page.click('e1');
  assert.deepEqual(h.of('Input.dispatchMouseEvent').map((p) => [p.type, p.x, p.y]), [['mouseMoved', 5, 10], ['mousePressed', 5, 10], ['mouseReleased', 5, 10]]);
  await assert.rejects(h.page.click('e9'), { message: STALE });
  h.emit('Page.frameNavigated', { frame: { id: 'main' } });
  await assert.rejects(h.page.click('e1'), { message: STALE });
});

test('typing replaces the text, an empty text clears it, and fields that take none are named', async () => {
  const h = fake();
  await h.page.snapshot();
  await h.page.type('e2', 'hello', { submit: true });
  assert.deepEqual(h.of('Input.insertText'), [{ text: 'hello' }]);
  assert.deepEqual(h.of('Input.dispatchKeyEvent').map((p) => `${p.type} ${p.key}`), ['keyDown Enter', 'keyUp Enter']);
  await h.page.type('e2', '');
  assert.equal(h.of('Input.insertText').length, 1);
  for (const [value, re] of [['locked', /disabled/], ['no-option', /no such option/], ['no-field', /takes no text/]]) {
    const g = fake({ 'Runtime.callFunctionOn': { result: { value } } });
    await g.page.snapshot();
    await assert.rejects(g.page.type('e2', 'x'), re);
  }
});

test('keys carry their modifiers, an unknown one is refused', async () => {
  const h = fake();
  await h.page.press('Control+a');
  const [down] = h.of('Input.dispatchKeyEvent');
  assert.deepEqual([down.type, down.modifiers, down.key, down.text], ['rawKeyDown', 2, 'a', undefined]);
  await h.page.press('+');
  await assert.rejects(h.page.press('Hyper+x'), /Unknown key/);
  await assert.rejects(h.page.press('Entr'), /Unknown key/);
});

test('a dialog never holds the page: an alert is confirmed, a question answered with no', () => {
  const h = fake();
  h.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
  h.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'sure?' });
  assert.deepEqual(h.of('Page.handleJavaScriptDialog'), [{ accept: true }, { accept: false }]);
  assert.match(h.page.consoleText(), /alert dialog, confirmed: hi\nconfirm dialog, answered with no: sure\?/);
});

test('console and network are kept with their outcome', () => {
  const h = fake();
  assert.equal(h.page.networkText(), '(nothing yet)');
  h.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'a' }, { type: 'object', value: { b: 1 } }] });
  h.emit('Network.requestWillBeSent', { requestId: '1', type: 'Fetch', request: { method: 'GET', url: 'http://localhost/x' } });
  h.emit('Network.responseReceived', { requestId: '1', response: { status: 404 } });
  h.emit('Network.requestWillBeSent', { requestId: '2', request: { method: 'POST', url: 'http://localhost/y' } });
  h.emit('Network.loadingFailed', { requestId: '2', errorText: 'net::ERR_FAILED' });
  assert.equal(h.page.consoleText(), 'log: a {"b":1}');
  assert.equal(h.page.networkText(), '404 GET http://localhost/x (Fetch)\nfailed: net::ERR_FAILED POST http://localhost/y');
});

test('a script that throws is told as such, a long answer says it was cut', async () => {
  const bad = fake({ 'Runtime.evaluate': { exceptionDetails: { text: 'Uncaught', exception: { description: 'ReferenceError: x is not defined' } } } });
  await assert.rejects(bad.page.run('x'), /ReferenceError/);
  const long = fake({ 'Runtime.evaluate': { result: { type: 'string', value: 'y'.repeat(30000) } } });
  assert.match(await long.page.run('y'), /\[cut: \d+ more characters\]$/);
});

test('a page that never answers ends the call with a sentence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = fake({ 'Runtime.evaluate': () => new Promise(() => {}) });
  const run = assert.rejects(h.page.run('new Promise(() => {})'), /within 10 seconds/);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(11000);
  await run;
});

test('the guard is not left to a service worker, and no system dialog can open', async () => {
  const h = fake();
  await h.page.start();
  assert.deepEqual(h.of('Network.setBypassServiceWorker'), [{ bypass: true }]);
  assert.deepEqual(h.of('Page.setInterceptFileChooserDialog'), [{ enabled: true }]);
});

// ----- the tool group -----

function browser(over = {}) {
  const calls = [];
  const page = new Proxy({}, { get: (_t, name) => (...a) => { calls.push([name, ...a]); return over[name] !== undefined ? over[name] : undefined; } });
  return {
    calls,
    open: async () => over.open || { ok: true, answer: 'local', url: 'http://localhost/', title: 'T' },
    act: async (fn) => ({ value: await fn(page), refused: over.refused || '', url: 'http://localhost/', title: 'T' }),
    close: async () => true,
  };
}
const text = (r) => r.content.map((c) => c.text || '').join('');

test('the tools check their arguments and never repeat what was typed', async () => {
  const b = browser();
  const typed = await run('browserType', { ref: 'e1', text: 'hunter2', submit: true }, { browser: b });
  assert.deepEqual(b.calls, [['type', 'e1', 'hunter2', { submit: true }]]);
  assert.ok(!JSON.stringify(typed).includes('hunter2'));
  for (const [name, args] of [['browserOpen', {}], ['browserClick', {}], ['browserType', { ref: 'e1' }], ['browserPress', {}], ['browserEval', {}], ['browserWait', { seconds: 'x' }]]) {
    assert.equal((await run(name, args, { browser: b })).isError, true, name);
  }
  assert.equal((await run('browserOpen', { url: 'x' }, {})).isError, true);
  assert.match(text(await run('nope', {}, { browser: b })), /Unknown tool/);
});

test('the answer to typing leaves out the address\'s query, where a form puts the text', async () => {
  const b = browser();
  b.act = async (fn) => { await fn({ type() {} }); return { refused: '', url: 'http://localhost/s?q=hunter2#x', title: 'hunter2 - search' }; };
  assert.ok(!JSON.stringify(await run('browserType', { ref: 'e1', text: 'hunter2' }, { browser: b })).includes('hunter2'));
});

test('a refusal is an error with its reason, a picture is an image, an inner error stays inside', async () => {
  assert.match(text(await run('browserOpen', { url: 'x' }, { browser: browser({ open: { ok: false, error: 'The user did not allow x.' } }) })), /did not allow/);
  const after = await run('browserClick', { ref: 'e1' }, { browser: browser({ refused: 'The user did not allow y.' }) });
  assert.equal(after.isError, true);
  assert.match(text(after), /Clicked\. The user did not allow y\./);
  const pic = await run('browserScreenshot', {}, { browser: browser({ screenshot: { data: 'AAAA', width: 4, height: 3 } }) });
  assert.deepEqual(pic.content[0], { type: 'image', data: 'AAAA', mimeType: 'image/png' });
  const broken = { act: async () => { throw new Error('inner secret detail'); } };
  assert.ok(!JSON.stringify(await run('browserSnapshot', {}, { browser: broken })).includes('secret'));
});

// ----- the flow -----

test('every browser tool has a wording, and nothing typed, scripted or queried reaches it', () => {
  for (const name of BROWSER_TOOL_NAMES) assert.match(appToolStep(`mcp__switchboard__${name}`, {}).label, /^Browser: (?!use)\S/, name);
  assert.equal(appToolStep('mcp__switchboard__browserOpen', { url: 'https://u:p@example.org/a?token=1#x' }).label, 'Browser: open https://example.org/a');
  const steps = [appToolStep('mcp__switchboard__browserType', { ref: 'e3', text: 'hunter2' }), appToolStep('mcp__switchboard__browserEval', { script: 'hunter2' })];
  assert.ok(!JSON.stringify(steps).includes('hunter2'));
  assert.equal(steps[0].label, 'Browser: type into e3');
  assert.equal(appToolStep('mcp__switchboard__browserNew', { text: 'hunter2' }).input, 'use');
  assert.equal(appToolStep('mcp__switchboard__startReview', {}), null);
  assert.equal(appToolStep('mcp__other__browserOpen', {}), null);
});

test('the recorded questions become steps in their place, and the snapshot stays valid', () => {
  const { emptyFlowSnapshot, validateSnapshot } = require('../src/shared/flow-snapshot');
  const step = (i, ts) => ({ id: `s${i}`, laneId: 'main', ordinal: i, turn: 1, kind: 'tool', label: 'x', ts, source: { sourceId: 'a', line: i, byteOffset: 0 }, checkpoint: null, tokens: null, flags: [], detail: {} });
  const snap = { ...emptyFlowSnapshot(), lanes: [{ id: 'main', parentLaneId: null, depth: 0, label: 'Main', kind: 'main', spawnAnchor: null, returnAnchor: null }], steps: [step(0, 100), step(1, 200), step(2, 300)] };
  withAppEvents(snap, [{ kind: 'stopped', at: 150 }, { kind: 'browser-permission', at: 250, label: 'Browser asked: denied', detail: 'example.org' }, { kind: 'browser-permission', at: 50, label: 'Browser asked: allowed once', detail: 'a.example' }]);
  assert.deepEqual(snap.steps.map((s) => s.label), ['x', 'Browser asked: allowed once: a.example', 'x', 'Browser asked: denied: example.org', 'x']);
  assert.deepEqual(snap.steps.map((s) => s.ordinal), [0, 1, 2, 3, 4]);
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
});
