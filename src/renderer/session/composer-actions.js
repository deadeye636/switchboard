// session/composer-actions.js — the composer's "+" menu (#920), in the footer under the input's text.
//
// A session with no terminal has a text field (`conversation-view.js`), and most of what can go into it is reachable
// only by typing (`/`, `@`, `!`) or by a chord nobody sees. The "+" button under the text opens a list of
// those actions, each with its key where it has one, so the menu also teaches the keys.
//
// It knows no backend, no session and no store. The view hands it `rowsFor()`, called on every open, which answers
// the rows that apply to the session right now:
//   [{ label, desc, hint, run }]
// `run` is called after the menu has closed. The list reuses the palette's rows (`.variable-palette`, `.vpal-*`), as
// the input's completion does, so it is styled like every other picker in the app.
//
// KEYS. The button is a normal button: Tab reaches it, Enter or Space opens the menu. While the menu is open the focus
// is in the list: ArrowUp/ArrowDown move, Enter takes the row, Escape or Tab closes the menu and hands the focus back
// to the button. Escape stops here, so it never reaches the view's own Escape, which stops a running turn.

function createComposerActions(button, anchor, rowsFor) {
  const doc = button.ownerDocument;
  const box = doc.createElement('div');
  box.className = 'popover variable-palette composer-actions';
  box.setAttribute('role', 'menu');
  box.tabIndex = -1;
  box.style.display = 'none';
  const list = doc.createElement('div');
  list.className = 'vpal-list';
  box.appendChild(list);
  anchor.appendChild(box);
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');

  let rows = [];
  let active = 0;
  let open = false;
  let ticket = 0;   // the newest open; a slower answer to an older one is dropped

  function onOutside(e) {
    if (!box.contains(e.target) && !button.contains(e.target)) close();
  }

  function close({ refocus = false } = {}) {
    ticket++;
    if (open) doc.removeEventListener('mousedown', onOutside, true);
    open = false;
    rows = [];
    box.style.display = 'none';
    list.replaceChildren();
    button.setAttribute('aria-expanded', 'false');
    if (refocus) button.focus();
  }

  function draw() {
    list.replaceChildren();
    rows.forEach((r, i) => {
      const row = doc.createElement('div');
      row.className = 'vpal-row' + (i === active ? ' active' : '');
      row.setAttribute('role', 'menuitem');
      const name = doc.createElement('span');
      name.className = 'vpal-name';
      name.textContent = r.label;
      if (r.desc) {
        const desc = doc.createElement('span');
        desc.className = 'composer-completion-desc';
        desc.textContent = r.desc;
        name.appendChild(desc);
      }
      row.appendChild(name);
      if (r.hint) {
        const hint = doc.createElement('span');
        hint.className = 'vpal-secret composer-completion-kind';
        hint.textContent = r.hint;
        row.appendChild(hint);
      }
      // mousedown, not click: the click would land after the focus has already moved.
      row.addEventListener('mousedown', (e) => { e.preventDefault(); take(i); });
      list.appendChild(row);
    });
    const current = list.children[active];
    if (current && typeof current.scrollIntoView === 'function') current.scrollIntoView({ block: 'nearest' });
  }

  function take(i) {
    const r = rows[i];
    if (!r) return;
    close();
    r.run();
  }

  async function show() {
    const mine = ++ticket;
    let got = [];
    try { got = (await rowsFor()) || []; } catch { got = []; }
    if (mine !== ticket) return;
    rows = got.filter(Boolean);
    if (!rows.length) { close(); return; }
    active = 0;
    open = true;
    box.style.display = '';
    button.setAttribute('aria-expanded', 'true');
    doc.addEventListener('mousedown', onOutside, true);
    draw();
    box.focus();
  }

  function move(step) {
    active = (active + step + rows.length) % rows.length;
    draw();
  }

  // The focus leaving by a key the menu does not own (an app chord, Alt+Tab) closes it too, so it is not left drawn
  // with its document listener live until the next press somewhere.
  box.addEventListener('focusout', (e) => {
    if (open && !box.contains(e.relatedTarget) && !button.contains(e.relatedTarget)) close();
  });

  box.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Enter' || e.key === ' ') take(active);
    else if (e.key === 'Escape' || e.key === 'Tab') close({ refocus: true });
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  button.addEventListener('click', () => { if (open) close({ refocus: true }); else show(); });

  return { open: show, close, isOpen: () => open, element: box };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createComposerActions };
}
