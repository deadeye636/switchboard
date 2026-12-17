'use strict';
// src/renderer/session/composer-actions.js (#920) — the composer's "+" menu, on its own: what it draws, the keys it
// owns while open, and that it runs a row only after it has closed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createComposerActions } = require('../src/renderer/session/composer-actions.js');

function setup(rowsFor) {
  const dom = new JSDOM('<!doctype html><body><div id="anchor"><button id="plus">+</button></div><div id="away"></div></body>');
  const doc = dom.window.document;
  const button = doc.getElementById('plus');
  const menu = createComposerActions(button, doc.getElementById('anchor'), rowsFor);
  const key = (k) => {
    const e = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    menu.element.dispatchEvent(e);
    return e;
  };
  const labels = () => [...menu.element.querySelectorAll('.vpal-row .vpal-name')].map((n) => n.firstChild.textContent);
  const active = () => menu.element.querySelector('.vpal-row.active .vpal-name').firstChild.textContent;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { dom, doc, button, menu, key, labels, active, settle };
}

test('a click opens the rows the caller answers, with their hints, and takes the focus into the list', async () => {
  const h = setup(() => [{ label: 'A', desc: 'first', hint: '@', run() {} }, { label: 'B', run() {} }]);
  h.button.click();
  await h.settle();
  assert.equal(h.menu.isOpen(), true);
  assert.deepEqual(h.labels(), ['A', 'B']);
  assert.equal(h.menu.element.querySelector('.composer-completion-kind').textContent, '@');
  assert.equal(h.button.getAttribute('aria-expanded'), 'true');
  assert.equal(h.doc.activeElement, h.menu.element);
});

test('the arrows wrap, Enter runs the row after the menu has closed', async () => {
  const ran = [];
  const h = setup(() => [{ label: 'A', run: () => ran.push(['A', h.menu.isOpen()]) }, { label: 'B', run: () => ran.push(['B', h.menu.isOpen()]) }]);
  h.button.click();
  await h.settle();
  h.key('ArrowUp');
  assert.equal(h.active(), 'B');
  h.key('ArrowDown');
  assert.equal(h.active(), 'A');
  h.key('ArrowDown');
  assert.equal(h.key('Enter').defaultPrevented, true);
  assert.deepEqual(ran, [['B', false]]);
});

test('Escape closes the menu, hands the focus back and goes no further', async () => {
  const h = setup(() => [{ label: 'A', run() {} }]);
  let reached = 0;
  h.doc.body.addEventListener('keydown', () => { reached++; });
  h.button.click();
  await h.settle();
  h.key('Escape');
  assert.equal(h.menu.isOpen(), false);
  assert.equal(h.menu.element.style.display, 'none');
  assert.equal(h.doc.activeElement, h.button);
  assert.equal(reached, 0, 'a running turn is not stopped by the key that closed the menu');
});

test('a press outside closes it, a second click on the button too, and no rows opens nothing', async () => {
  const h = setup(() => [{ label: 'A', run() {} }]);
  h.button.click();
  await h.settle();
  h.doc.getElementById('away').dispatchEvent(new h.dom.window.MouseEvent('mousedown', { bubbles: true }));
  assert.equal(h.menu.isOpen(), false);
  h.button.click();
  await h.settle();
  h.button.click();
  assert.equal(h.menu.isOpen(), false);
  const empty = setup(() => []);
  empty.button.click();
  await empty.settle();
  assert.equal(empty.menu.isOpen(), false);
});

test('a slow answer to an earlier open does not reopen a menu that was closed meanwhile', async () => {
  let release;
  const h = setup(() => new Promise((r) => { release = () => r([{ label: 'A', run() {} }]); }));
  h.button.click();
  h.menu.close();
  release();
  await h.settle();
  assert.equal(h.menu.isOpen(), false);
});

test('the focus leaving for somewhere else closes it; into the button does not', async () => {
  const h = setup(() => [{ label: 'A', run() {} }]);
  h.button.click();
  await h.settle();
  h.menu.element.dispatchEvent(new h.dom.window.FocusEvent('focusout', { relatedTarget: h.button }));
  assert.equal(h.menu.isOpen(), true, 'a click on the button toggles it itself');
  h.menu.element.dispatchEvent(new h.dom.window.FocusEvent('focusout', { relatedTarget: h.doc.getElementById('away') }));
  assert.equal(h.menu.isOpen(), false);
});
