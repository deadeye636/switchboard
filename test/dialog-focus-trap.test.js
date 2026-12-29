// What `trapControlDialogFocus` does for a dialog of any look (#978). Its use by every dialog is `dialog-modal-markup.test.js`;
// what `showControlDialog` makes of it is `control-dialog-a11y.test.js`.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, '..', 'src', 'renderer', 'dialogs', 'control-dialogs.js');

function setup(t) {
  const dom = new JSDOM('<!DOCTYPE html><body><button id="opener"></button><button id="other"></button></body>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  const ctx = dom.getInternalVMContext();
  window.escapeHtml = String;
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx, { filename: 'control-dialogs.js' });
  const doc = window.document;
  const trap = vm.runInContext('trapControlDialogFocus', ctx);
  const key = (name, more) => {
    const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...more });
    (doc.activeElement || doc.body).dispatchEvent(event);
    return event.defaultPrevented;
  };
  const open = (html) => {
    const overlay = doc.createElement('div');
    overlay.innerHTML = `<div role="dialog">${html}</div>`;
    doc.body.append(overlay);
    const release = trap(overlay, overlay.firstChild);
    return { overlay, dialog: overlay.firstChild, close: () => { overlay.remove(); release(); } };
  };
  return { window, doc, key, open, at: () => doc.activeElement.id, focus: (id) => doc.getElementById(id).focus(), tick: () => new Promise((r) => window.setTimeout(r, 5)) };
}

test('Tab goes round over every kind of control, and only over those it can stop at', (t) => {
  const { key, open, at, focus } = setup(t);
  open('<input type="hidden"><button disabled></button><select id="first"></select><p id="text" tabindex="-1"></p><button id="mid"></button><textarea id="last"></textarea><button tabindex="-1"></button>');
  focus('last');
  assert.deepEqual([key('Tab'), at()], [true, 'first']);
  assert.deepEqual([key('Tab', { shiftKey: true }), at()], [true, 'last']);
  focus('mid');
  assert.equal(key('Tab'), false, 'between two of them the browser moves it');
  focus('text');
  assert.equal(key('Tab'), false, 'from its text there is one ahead');
  focus('last');
  assert.deepEqual([key('Tab', { ctrlKey: true }), at()], [false, 'last'], 'Ctrl+Tab is the app\'s');
});

test('a dialog nobody gave the focus takes it itself, and presses nothing', async (t) => {
  const { doc, key, open, at, focus, tick } = setup(t);
  focus('opener');
  const d = open('<button id="a"></button><button id="b"></button>');
  await tick();
  assert.equal(doc.activeElement, d.dialog);
  assert.deepEqual([key('Tab', { shiftKey: true }), at()], [true, 'b'], 'backwards from the dialog there is nothing ahead');
  d.close();
  assert.equal(at(), 'opener');
  const own = open('<button id="c"></button>');
  focus('c');
  await tick();
  assert.equal(at(), 'c', 'one that was given the focus keeps it there');
  own.close();
});

test('only the top dialog holds the focus, and the one below has it again afterwards', async (t) => {
  const { key, open, at, focus, tick } = setup(t);
  const low = open('<button id="low"></button>');
  focus('low');
  const top = open('<button id="top"></button>');
  await tick();
  focus('other');
  assert.deepEqual([key('Tab'), at()], [true, 'top']);
  top.close();
  assert.equal(at(), 'low');
  focus('other');
  assert.deepEqual([key('Tab'), at()], [true, 'low']);
  low.close();
  assert.equal(key('Tab'), false);
});

test('the focus is not taken from what claimed it, and a key that closes does not reach what gets it', async (t) => {
  const { doc, key, open, at, focus, tick } = setup(t);
  focus('opener');
  const started = open('<button id="start"></button>');
  focus('start');
  started.overlay.remove();
  focus('other');
  started.close();
  assert.equal(at(), 'other', 'the session it started has the focus');

  focus('opener');
  const asked = open('<button id="cancel"></button>');
  focus('cancel');
  doc.addEventListener('keydown', () => asked.close(), { once: true });
  key('Escape');
  assert.notEqual(at(), 'opener', 'its keypress is still on the way');
  await tick();
  assert.equal(at(), 'opener');
});

test('a dialog that follows one closed by a key gives the focus back to what had it before both', async (t) => {
  const { doc, key, open, at, focus, tick } = setup(t);
  focus('opener');
  const first = open('<button id="save"></button>');
  focus('save');
  let second = null;
  doc.addEventListener('keydown', () => { first.close(); second = open('<input id="label">'); focus('label'); }, { once: true });
  key('Enter');
  await tick();
  assert.equal(at(), 'label');
  second.close();
  assert.equal(at(), 'opener');
});
