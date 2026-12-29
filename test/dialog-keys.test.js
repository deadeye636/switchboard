// A key pressed while a dialog is open has one owner, and Enter on a button is that button's (#979).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const stripComments = require('./helpers/strip-comments');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const strip = typeof stripComments === 'function' ? stripComments : stripComments.stripComments;

function setup(t) {
  const dom = new JSDOM('<!DOCTYPE html><body></body>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  const ctx = dom.getInternalVMContext();
  const ran = [];
  Object.assign(window, {
    escapeHtml: String, cleanDisplayName: String, buildHandoffTemplate: () => 'starter', registerCommandAction: () => {},
    api: new Proxy({}, { get: () => async () => null }),
  });
  for (const file of ['dialogs/control-dialogs.js', 'dialogs/dialogs.js', 'handoff/handoff.js']) {
    vm.runInContext(fs.readFileSync(path.join(RENDERER, file), 'utf8'), ctx, { filename: file });
  }
  window.ran = ran;
  vm.runInContext('launchTerminalSession = (project, launcher) => { ran.push(launcher.command); };', ctx);
  const doc = window.document;
  /** What a browser does with a key: the event, and for Enter on a button its click unless a handler prevented it. */
  const press = (key, on = doc.activeElement) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    on.dispatchEvent(event);
    if (key === 'Enter' && on.tagName === 'BUTTON' && on.isConnected && !event.defaultPrevented) on.click();
  };
  const call = (code) => vm.runInContext(code, ctx);
  const tick = () => new Promise((r) => window.setTimeout(r, 5));
  return { window, doc, press, call, tick, ran, dialogs: () => [...doc.querySelectorAll('[aria-modal="true"]')].map((d) => d.querySelector('h3').textContent.trim()) };
}

test('Enter on Cancel cancels; in a field and on the main button it runs the action once', async (t) => {
  const { doc, press, call, ran, dialogs, tick } = setup(t);
  const command = (sel) => {
    call("showCustomCommandDialog({ projectPath: '/p' })");
    doc.getElementById('ccd-command').value = 'make';
    press('Enter', doc.querySelector(sel));
    assert.deepEqual(dialogs(), [], sel);
    return ran.splice(0);
  };
  assert.deepEqual(command('.new-session-cancel-btn'), []);
  assert.deepEqual(command('#ccd-command'), ['make']);
  assert.deepEqual(command('.new-session-start-btn'), ['make']);

  const label = async (sel) => {
    const answer = call("showHandoffSaveDialog({ name: 'Work' })");
    press('Enter', doc.querySelector(sel));
    return Promise.race([answer, tick().then(() => 'still open')]);
  };
  assert.equal(await label('.new-session-cancel-btn'), null, 'nothing is saved');
  assert.match(await label('#handoff-save-label'), /^Work/);
  assert.match(await label('.new-session-start-btn'), /^Work/);
});

test('Escape goes to the dialog on top alone, and the one below keeps its content', async (t) => {
  const { doc, press, call, dialogs, tick } = setup(t);
  call("showHandoffReviewDialog({ sessionId: 's' }, null, 'the packet').then((r) => { ran.push(r); })");
  await tick();
  press('Escape');
  assert.deepEqual(dialogs(), ['Review Handoff Packet', 'Discard this handoff?']);
  press('Escape');
  await tick();
  assert.deepEqual(dialogs(), ['Review Handoff Packet'], 'the question is gone and does not come again');
  assert.equal(doc.getElementById('handoff-packet-text').value, 'the packet');
  press('Escape');
  assert.equal(dialogs().length, 2, 'the next one is the lower dialog\'s again');
});

test('a view behind sees that the key was a dialog\'s, whichever of the two is asked first', (t) => {
  const { window, doc, press, call } = setup(t);
  const seen = [];
  doc.addEventListener('keydown', (e) => seen.push(!!window.dialogOfKey(e)));
  call("showCustomCommandDialog({ projectPath: '/p' })");
  doc.addEventListener('keydown', (e) => seen.push(!!window.dialogOfKey(e)));
  press('Escape');
  assert.deepEqual(seen.splice(0), [true, true], 'also after the dialog has closed on it');
  press('Escape', doc.body);
  assert.deepEqual(seen, [false, false]);
});

// ── Every dialog ─────────────────────────────────────────────────────────────────────────────────────────────────────

// The name is empty for a function written in place.
const LISTENS = /(?:document|window)\.addEventListener\(\s*['"]keydown['"]\s*,\s*(?:(?!function\b|async\b)(\w+)\s*[,)])?/g;

/** The text of `function name(` or `name = (`, up to its closing brace. */
function bodyOf(source, name) {
  const at = source.search(new RegExp(`function ${name}\\(|\\b${name} = \\(`));
  if (at < 0) return '';
  let depth = 0;
  for (let i = source.indexOf('{', at); i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(at, i + 1);
  }
  return '';
}

// Handlers that take Enter by what has the focus, and say so with their own comparison.
const OWN_ENTER = new Map([
  ['dialogs/control-dialogs.js', 'showControlDialog names each of its buttons, and `enterConfirms` can switch Enter off'],
  ['session/branch-tree-dialog.js', 'Enter is for the tree list only'],
  ['session/servers-dialog.js', 'Enter is for its list, its menu and one field'],
]);

/** What a dialog's handler on the document leaves out. `source` starts where the dialog is made. */
function faultsOf(source, whole, ownEnter = false) {
  const faults = [];
  for (const [, name] of source.matchAll(LISTENS)) {
    const body = name && (bodyOf(source, name) || bodyOf(whole, name));
    if (!body) { faults.push('listens with a function that has no name here: name it, so that this test can read it'); continue; }
    if (!/dialogOfKey\(\w+\)/.test(body)) faults.push('does not ask dialogOfKey(e) whose key it is');
    if (/key === ['"]Enter['"]/.test(body) && !ownEnter) faults.push('takes every Enter: use isMainEnter(e)');
  }
  return faults;
}

test('every dialog that listens on the document asks whose key it is', () => {
  const faults = [];
  let handlers = 0;
  const excused = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.name.endsWith('.js') || e.name.endsWith('-bundle.js')) continue;
      const whole = strip(fs.readFileSync(full, 'utf8'));
      if (!whole.includes('trapControlDialogFocus(')) continue;
      const rel = path.relative(RENDERER, full).replace(/\\/g, '/');
      if (OWN_ENTER.has(rel) && /key === 'Enter'/.test(whole)) excused.add(rel);
      for (const piece of whole.split(/(?=overlay = document\.createElement\()/).slice(1)) {
        handlers += [...piece.matchAll(LISTENS)].length;
        faults.push(...faultsOf(piece, whole, OWN_ENTER.has(rel)).map((f) => `${rel}: ${f}`));
      }
    }
  };
  walk(RENDERER);
  assert.ok(handlers > 15, `the scan found only ${handlers} handlers`);
  assert.deepEqual(faults, []);
  assert.deepEqual([...excused].sort(), [...OWN_ENTER.keys()].sort(), 'an exemption nothing needs any more');
});

test('the scan sees a handler that asks nothing', () => {
  const of = (body) => { const s = `function onKey(e) { ${body} } document.addEventListener('keydown', onKey);`; return faultsOf(s, s).length; };
  assert.equal(of("if (e.key === 'Escape') close();"), 1);
  assert.equal(of("if (dialogOfKey(e) !== overlay) return; if (e.key === 'Enter') run();"), 1);
  assert.equal(of("if (dialogOfKey(e) !== overlay) return; if (e.key === 'Enter' && e.target !== tags) add();"), 1, 'one field left out is not every button');
  for (const inPlace of ['(e) => { close(); }', 'function (e) { close(); }', 'function esc(e) { close(); }', 'e => close()']) {
    for (const on of ["document.addEventListener('keydown', ", 'window.addEventListener("keydown", ']) assert.equal(faultsOf(`${on}${inPlace});`, '').length, 1, on + inPlace);
  }
  assert.equal(of("if (dialogOfKey(e) !== overlay) return; if (isMainEnter(e)) run(); else if (e.key === 'Escape') close();"), 0);
});
