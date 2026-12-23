// settings-browser-access.js — the addresses the built-in browser may open without a question, and never opens (#952, spec 52 E2).
//
// One piece for both scopes: `bind(body, signal, projectPath)` fills `#sv-browser-access`; without a project it is the global
// list. Two doors, `window.api.browserAccessGet` / `browserAccessSet` (src/app/browser-access.js). A change goes to main at once and is no
// part of the settings Save, because an "Always allow" is written while this page may be open: main puts the stored lists back over
// what a Save sends. What an entry is decides `src/shared/browser-address.js`, in main. Every string is set as text.
(function (root) {
  'use strict';
  const FAILED = 'The change could not be saved.';
  const NAMES = { allow: 'Always allowed', block: 'Blocked' };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function bind(body, signal, projectPath = null) {
    const host = body.querySelector('#sv-browser-access');
    const api = root.api;
    if (!host || !api || typeof api.browserAccessGet !== 'function') return;
    const list = el('div', 'sv-browser-access-list');
    const line = el('div', 'sv-mcp-row sv-block-add');
    const input = el('input', 'settings-input');
    input.type = 'text';
    input.id = 'sv-browser-access-entry';
    input.placeholder = 'example.org';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Address');
    const button = (text, which) => {
      const b = el('button', 'settings-action-btn', text);
      b.type = 'button';
      b.dataset.list = which;
      b.addEventListener('click', () => write({ list: which, entry: input.value, on: true }, true), { signal });
      return b;
    };
    const msg = el('div', 'settings-hint sv-mcp-form-msg sv-block-msg', '');
    msg.setAttribute('aria-live', 'polite');
    line.append(input, button('Always allow', 'allow'), button('Block', 'block'));
    host.replaceChildren(list, line, msg);
    let seq = 0;

    async function load() {
      const mine = ++seq;
      let got = null;
      try { got = await api.browserAccessGet({ projectPath }); } catch { got = null; }
      if (signal.aborted || mine !== seq) return;
      list.textContent = '';
      if (!got || got.ok !== true || !Array.isArray(got.allow) || !Array.isArray(got.block)) { list.appendChild(el('div', 'sv-block-empty', 'The list could not be read.')); return; }
      if (!got.allow.length && !got.block.length) list.appendChild(el('div', 'sv-block-empty', 'No addresses yet.'));
      for (const which of ['allow', 'block']) {
        for (const entry of got[which]) {
          const row = el('div', 'settings-field');
          const info = el('div', 'settings-field-info');
          info.append(el('span', 'settings-label', entry), el('div', 'settings-description', NAMES[which]));
          const control = el('div', 'settings-field-control sv-mcp-row');
          const remove = el('button', 'settings-action-btn danger', 'Remove');
          remove.type = 'button';
          remove.setAttribute('aria-label', `Remove ${entry}`);
          remove.addEventListener('click', () => write({ list: which, entry, on: false }), { signal });
          control.appendChild(remove);
          row.append(info, control);
          list.appendChild(row);
        }
      }
    }

    async function write(change, clear = false) {
      msg.textContent = '';
      let res = null;
      try { res = await api.browserAccessSet({ projectPath, ...change }); } catch { res = null; }
      if (signal.aborted) return;
      if (!res || res.ok !== true) msg.textContent = (res && res.error) || FAILED;
      else if (clear) input.value = '';
      load();
    }

    const off = typeof api.onBrowserAccessChanged === 'function' ? api.onBrowserAccessChanged(() => { if (!signal.aborted) load(); }) : null;
    if (typeof off === 'function') signal.addEventListener('abort', off, { once: true });
    return load();
  }

  /** The section both settings pages show. `project`: whether it is a project's. */
  const sectionHtml = (project) => `
          <div class="settings-section sv-block">
              <div class="settings-field-info sv-block-head">
                <div class="settings-field-header"><span class="settings-label">Built-in browser: addresses</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
                <div class="settings-description">${project ? 'Which addresses an agent in this project may open without asking you.' : 'Which addresses an agent in any project may open without asking you.'}</div>
                <div class="settings-more">Local addresses always open unless you block them. Any other address asks you when an agent first wants to open it. ${project ? 'An entry here wins over the global list. ' : 'A project\'s own list wins over this one. '}An entry covers http and https of exactly that host; add the port when it is not the usual one. Changes apply at once. The browser itself is switched on per backend, with Offer the browser tools.</div>
              </div>
            <div id="sv-browser-access" class="sv-block-card"></div>
          </div>`;

  root.settingsBrowserAccess = { bind, sectionHtml };
}(window));
