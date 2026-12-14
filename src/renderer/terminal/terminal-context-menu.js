// --- Terminal right-click context menu ---
//
// xterm's built-in `contextmenu` handler (rightClickHandler in @xterm/xterm)
// moves the hidden helper textarea under the cursor and fills it with the
// current selection — on Linux this surfaces as a stray "paste" into the
// prompt. xterm's link service also fires link `activate` on ANY mouseup
// (no button guard), so a right-click over a file link re-opens it. We
// intercept `contextmenu` in capture phase (see setupTerminalContextMenu in
// terminal-manager.js) so neither default runs, then apply the user's chosen
// behavior.
//
// Behavior is gated by the global `terminalRightClickMode`, persisted as the
// `terminalRightClick` global setting and pushed live via
// window._applyTerminalRightClick:
//   'menu'           → show this context menu (default)
//   'copy-paste'     → copy the selection, or paste when nothing is selected
//   'copy-on-select' → finishing a selection copies it; the right button always pastes (#464)
//   'paste'          → right-click pastes the clipboard (PuTTY-style), no menu
//   'default'        → leave xterm's native right-click behavior untouched
//   'none'           → right-click does nothing
//
// `paste` and `none` are reachable only by editing the stored settings: `none` is a mode whose whole
// behaviour is "nothing happens", and `paste` is the half of `copy-on-select` that nobody asked for
// separately. They stay implemented because a stored value must not become an unknown one.
//
// 'copy' was a MODE and is now a stored value that resolves to `copy-on-select` (#464). It copied the
// selection and, with nothing selected, did nothing — while switching the menu off, so pasting was left
// to Ctrl/Cmd+V. `resolveRightClickMode` is where that value lands now; nothing rewrites the database.
//
// Depends on globals: openFileInPanel (file-panel.js), terminalSelectionText (selection-text.js),
// window.api.
// `pasteIntoTerminal` / `insertResolvedText` live here but are the app's paste path: terminal/variable-palette.js
// and panels/variables-panel.js call them too, so a variable inserts the same way from every surface.
// Pure helpers (fileUriToPath / classifyLinkUri / buildTerminalMenuItems) are
// unit-tested; showTerminalContextMenu does the DOM rendering.

let terminalRightClickMode = 'menu';

// The text a COPY of this selection produces (#467, #526). `getSelection()` welds a row painted out to
// the last column onto whatever the CLI painted next, so the text is rebuilt from the buffer —
// selection-text.js carries the reasoning. Every surface that hands a selection to a person goes through
// here, the clipboard and a task's quote alike; only the search-bar prefill does not, on purpose, because
// a search needle must not carry injected breaks.
//
// Resolved per call rather than at load: this file is a plain script in the renderer (where the helper is
// a global) and a CommonJS module under `node --test` (where it is not).
function terminalCopyText(terminal) {
  const build = typeof terminalSelectionText === 'function'
    ? terminalSelectionText
    : (typeof require === 'function' ? require('./selection-text').terminalSelectionText : null);
  return build ? build(terminal) : terminal.getSelection();
}

// The stored value → the mode that runs. A migration in a function, the same shape as
// `resolveSessionDisplayMode` (grid-layout.js) and for the same reason: nothing rewrites the settings
// blob, so an install that never opens Settings has to land on the right mode the first time it is read.
// Anything unknown falls to the default rather than to whatever happens to be first.
const RIGHT_CLICK_MODES = ['menu', 'copy-paste', 'copy-on-select', 'action-bar', 'paste', 'default', 'none'];

function resolveRightClickMode(stored) {
  if (stored === 'copy') return 'copy-on-select';
  return RIGHT_CLICK_MODES.includes(stored) ? stored : 'menu';
}

// Convert a file:// URI to a filesystem path, or null if it isn't one.
function fileUriToPath(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    let p = decodeURIComponent(new URL(uri).pathname);
    // Windows: URL().pathname keeps a leading slash before the drive letter
    // ("/D:/x"); strip it so shell.openPath/execFile get a valid path. Mirrors
    // openTerminalFileUri in terminal-manager.js — without it "Open in system
    // editor" / "Copy path" silently failed on Windows (#69).
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return p;
  } catch {
    return null;
  }
}

// Classify the link (if any) under the cursor into the actions we can offer.
function classifyLinkUri(uri) {
  if (typeof uri !== 'string' || !uri) return { kind: null };
  if (uri.startsWith('file://')) {
    const path = fileUriToPath(uri);
    return path ? { kind: 'file', path } : { kind: null };
  }
  if (/^https?:\/\//i.test(uri)) return { kind: 'url', url: uri };
  return { kind: null };
}

// Build the ordered list of menu items for a right-click. Returns an array of
// entries; a `null` entry marks a separator. An entry may carry `children` (a
// nested item array) to render a flyout submenu. Pure — the caller
// (runTerminalMenuAction) maps each leaf id to an effect.
//
// `isBookmarked` toggles the bookmark label add↔remove. `variables` (when provided
// as an array of { id, name, secret, scope }) appends the Variables submenu: ONE
// list in the order given — the manual order from the variables manager (#676) —
// with a Global/Project badge per row instead of a submenu per scope. Omit it
// (null) to leave the menu unchanged (e.g. tests).
function buildTerminalMenuItems({ linkUri, hasSelection, variables = null, externalEditor = false }) {
  const items = [];
  const link = classifyLinkUri(linkUri);
  if (link.kind === 'file') {
    items.push({ id: 'open-panel', label: 'Open in panel' });
    items.push({ id: 'open-system', label: 'Open in system editor' });
    if (externalEditor) items.push({ id: 'open-editor', label: 'Open in external editor' });
    items.push({ id: 'copy-path', label: 'Copy path' });
  } else if (link.kind === 'url') {
    items.push({ id: 'open-browser', label: 'Open in browser' });
    items.push({ id: 'copy-link', label: 'Copy link' });
  }
  if (items.length) items.push(null); // separator before the generic actions
  if (hasSelection) items.push({ id: 'copy', label: 'Copy' });
  items.push({ id: 'paste', label: 'Paste' });
  items.push({ id: 'select-all', label: 'Select all' });
  items.push(null);
  items.push({ id: 'create-task', label: 'Create task' });
  if (Array.isArray(variables)) {
    const children = variables.filter(Boolean).map(v => ({
      id: `insert-variable:${v.id}`,
      label: v.secret ? `${v.name}  ·secret` : v.name,
      badge: v.scope === 'project' ? 'Project' : 'Global',
    }));
    if (children.length) {
      children.push(null);
      children.push({ id: 'manage-variables', label: 'Manage variables…' });
      items.push(null); // separator before the Variables submenu
      items.push({ id: 'variables', label: 'Variables', children });
    }
  }
  return items;
}

// Paste `text` into the terminal. For a MULTILINE paste while the program has
// bracketed-paste mode on (e.g. Claude Code), send the bracketed sequence
// ourselves with \n preserved. xterm's terminal.paste() normalizes every newline
// to \r, which makes a pasted multiline block render as one wrapping unit that
// merges lines on resize (a real terminal keeps \n). Single-line pastes and
// non-bracketed programs fall back to terminal.paste() unchanged.
function pasteIntoTerminal(terminal, sessionId, text) {
  if (typeof text !== 'string' || !text) return;
  const bracketed = !!(terminal && terminal.modes && terminal.modes.bracketedPasteMode);
  if (bracketed && sessionId && /[\r\n]/.test(text)) {
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      // Strip any end-of-paste marker the text itself carries. Without this the wrapper below closes early
      // and everything after it arrives as KEYSTROKES rather than pasted text — i.e. the pasted content
      // decides it is a command. xterm does not strip it either (neither its paste() nor its bracketing
      // helper), so this is the only place it can be done. Whatever is being pasted, it does not get to end
      // its own paste.
      .replace(/\x1b\[201~/g, '');
    // The one input seam (`shell/prompt-staging.js`) — a paste leaves text in the prompt line without
    // submitting it, which is exactly the state a staged prompt has to wait for.
    sendSessionInput(sessionId, '\x1b[200~' + normalized + '\x1b[201~');
    return;
  }
  if (terminal && typeof terminal.paste === 'function') terminal.paste(text);
}

// Place a RESOLVED variable's text in the terminal. The one entry point for all three insert surfaces (the
// palette, the quick-pick, the context menu), because the multi-line answer has to be the same in each.
//
// Main no longer refuses a line break (that made a multi-line prompt uninsertable), so the paste is what
// keeps it from being read as Enter. Where the program has bracketed-paste mode off there is no wrapper to
// hide behind — xterm's own paste() normalizes every newline to \r, i.e. submits — so the breaks collapse to
// spaces instead. The insert lands either way; only its layout changes.
//
// `submit` sends the Enter SEPARATELY, after the paste has closed. Appending it to the text would put it
// inside the bracketed packet, where it is just another character of the pasted block. It also goes only
// when the text ITSELF went — a bare Enter on a session whose text was dropped submits whatever the
// composer already held.
//
// A session can be running without this window holding an xterm for it, and `terminal.paste()` is a local
// call: without the IPC fallback the text would vanish with no error. The quick-pick used to write straight
// through `sendInput`, so this is the one thing that path relied on. Returns whether the text was delivered.
function insertResolvedText(terminal, sessionId, text, { trailing = '', submit = false, skill = null } = {}) {
  if (typeof text !== 'string' || !text) return false;
  // A session with no terminal (#568) takes the text into its own input field, line breaks and all — there
  // is no paste mode to hide them behind and none needed. Without this the text would go down the pipe as
  // keystrokes with no Enter after them and wait there, invisible, for the next turn.
  const conversation = sessionId && typeof openSessions !== 'undefined'
    ? (openSessions.get(sessionId) || {}).conversation : null;
  if (conversation) return conversation.insertText(text + trailing, skill ? { submit, skill } : { submit });
  const bracketed = !!(terminal && terminal.modes && terminal.modes.bracketedPasteMode);
  const body = (bracketed && sessionId) ? text : text.replace(/[\r\n]+/g, ' ');
  const payload = body + trailing;
  if (terminal && (bracketed || typeof terminal.paste === 'function')) {
    pasteIntoTerminal(terminal, sessionId, payload);
  } else if (sessionId) {
    sendSessionInput(sessionId, payload); // no xterm here — the breaks are already collapsed
  } else {
    return false;
  }
  if (submit && sessionId) sendSessionInput(sessionId, '\r');
  return true;
}

// Fetch the saved variables that apply to the session's project for the Variables
// submenu, in the order main hands them over — the manual order (#676), global and
// project mixed. Returns [] on any error (the submenu is then not added).
async function fetchMenuVariables(projectPath) {
  let rows;
  try { rows = await window.api.listSavedVariables(projectPath || null); } catch { return []; }
  return Array.isArray(rows) ? rows.filter(Boolean) : [];
}

// Execute the effect for a chosen menu item.
async function runTerminalMenuAction(id, ctx) {
  const { terminal, sessionId, linkUri } = ctx;
  const link = classifyLinkUri(linkUri);
  if (id === 'manage-variables') {
    window.openVariablesTab?.();
    return;
  }
  if (typeof id === 'string' && id.startsWith('insert-variable:')) {
    const varId = id.slice('insert-variable:'.length);
    try {
      // SECURITY: never type a secret's plaintext. Main resolves the insert-
      // template (raw value, temp-file path, or shell ref) and reads the shell
      // family off the session itself; fall back to clipboard for shells
      // without inline-ref support.
      const res = await window.api.resolveVariableInsert(varId, sessionId);
      if (res && res.ok && typeof res.text === 'string') {
        insertResolvedText(terminal, sessionId, res.text);
      } else if (res && res.fallback === 'copy') {
        await window.api.writeClipboard(res.value || '');
        window.showControlToast?.({ message: "Secret copied — paste manually (shell doesn't support inline refs)", timeoutMs: 3000 });
      }
    } catch { /* variable gone / decrypt failed — no-op */ }
    try { terminal.focus(); } catch {}
    return;
  }
  switch (id) {
    case 'open-panel':
      if (link.kind === 'file' && typeof openFileInPanel === 'function') {
        openFileInPanel(sessionId, link.path);
      }
      break;
    case 'open-system':
      if (link.kind === 'file') window.api.openPath(link.path);
      break;
    case 'open-editor':
      if (link.kind === 'file') window.api.openInEditor(link.path);
      break;
    case 'copy-path':
      if (link.kind === 'file') window.api.writeClipboard(link.path);
      break;
    case 'open-browser':
      if (link.kind === 'url') window.api.openExternal(link.url);
      break;
    case 'copy-link':
      if (link.kind === 'url') window.api.writeClipboard(link.url);
      break;
    case 'copy':
      if (terminal.hasSelection()) window.api.writeClipboard(terminalCopyText(terminal));
      break;
    case 'paste':
      try {
        const text = await window.api.readClipboard();
        if (text) pasteIntoTerminal(terminal, sessionId, text);
      } catch { /* clipboard unavailable — no-op */ }
      break;
    case 'select-all':
      terminal.selectAll();
      break;
    case 'create-task':
      if (window.tasksView) {
        // No selection → a plain session task; with a selection → include the quote.
        window.tasksView.createFromSource({ sessionId, quote: terminal.hasSelection() ? terminalCopyText(terminal) : undefined });
      }
      break;
  }
  // Restore focus to the terminal for in-terminal actions — the menu button
  // took focus and the right-click never focused the terminal itself.
  if (id === 'paste' || id === 'copy' || id === 'select-all') {
    try { terminal.focus(); } catch {}
  }
}

// --- Menu DOM (single instance at a time) ---
let activeTerminalMenu = null;
let activeTerminalMenuSessionId = null;

function onTerminalMenuClickOutside(e) {
  if (activeTerminalMenu && !activeTerminalMenu.contains(e.target)) closeTerminalContextMenu();
}
function onTerminalMenuKey(e) {
  if (e.key === 'Escape') closeTerminalContextMenu();
}

function closeTerminalContextMenu() {
  if (activeTerminalMenu) {
    activeTerminalMenu.remove();
    activeTerminalMenu = null;
    activeTerminalMenuSessionId = null;
  }
  document.removeEventListener('mousedown', onTerminalMenuClickOutside, true);
  document.removeEventListener('keydown', onTerminalMenuKey, true);
}

// Close the menu if it belongs to a session being torn down — otherwise its
// button closures would call paste()/selectAll() on a disposed xterm instance.
// Called from destroySession (terminal-manager.js).
function closeTerminalContextMenuForSession(sessionId) {
  if (activeTerminalMenu && activeTerminalMenuSessionId === sessionId) closeTerminalContextMenu();
}

// Render items into a container, recursing into `children` as flyout submenus.
// Submenu parents are divs (not buttons) so they can hold a nested popover; leaf
// entries are buttons. Show/hide is pure CSS (:hover/:focus-within).
// Show `sub` next to its parent option, clamped inside the viewport: open to the
// right by default, flip left if it would overflow, and shift up off the bottom.
function openSubmenu(parentEl, sub) {
  sub.style.position = 'fixed';
  sub.style.display = 'block';
  const pr = parentEl.getBoundingClientRect();
  const sw = sub.offsetWidth;
  const sh = sub.offsetHeight;
  let left = pr.right - 2;
  if (left + sw > window.innerWidth - 2) left = pr.left - sw + 2; // flip leftward
  if (left < 2) left = 2;
  let top = pr.top - 4;
  if (top + sh > window.innerHeight - 2) top = Math.max(2, window.innerHeight - sh - 2);
  sub.style.left = left + 'px';
  sub.style.top = top + 'px';
}

function closeSubmenu(sub) {
  sub.style.display = 'none';
  // Reset any nested flyouts so they don't reappear without a fresh hover.
  sub.querySelectorAll('.terminal-context-submenu').forEach(s => { s.style.display = 'none'; });
}

function renderMenuItems(container, items, ctx) {
  for (const item of items) {
    if (item === null) {
      const sep = document.createElement('div');
      sep.className = 'popover-separator';
      container.appendChild(sep);
      continue;
    }
    if (item.children && item.children.length) {
      const parent = document.createElement('div');
      parent.className = 'popover-option has-submenu';
      parent.setAttribute('tabindex', '0');
      const label = document.createElement('span');
      label.textContent = item.label;
      const arrow = document.createElement('span');
      arrow.className = 'submenu-arrow';
      arrow.textContent = '›';
      parent.appendChild(label);
      parent.appendChild(arrow);
      const sub = document.createElement('div');
      sub.className = 'popover terminal-context-submenu';
      renderMenuItems(sub, item.children, ctx);
      parent.appendChild(sub);
      // Position the flyout in JS so it stays inside the viewport (pure-CSS
      // left:100% runs off-screen near the edges). mouseleave doesn't fire when
      // moving into `sub` (a DOM descendant), so open-on-enter/close-on-leave is
      // enough. `sub` is position:fixed, so it isn't clipped by any ancestor.
      parent.addEventListener('mouseenter', () => openSubmenu(parent, sub));
      parent.addEventListener('focusin', () => openSubmenu(parent, sub));
      parent.addEventListener('mouseleave', () => closeSubmenu(sub));
      container.appendChild(parent);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = 'popover-option';
    btn.textContent = item.label;
    if (item.badge) {
      // A variable's scope (#676): the submenu is one list now, so the scope is said on the row.
      const badge = document.createElement('span');
      badge.className = 'va-tag va-scope-badge';
      badge.textContent = item.badge;
      btn.appendChild(badge);
    }
    btn.addEventListener('click', () => {
      closeTerminalContextMenu();
      runTerminalMenuAction(item.id, ctx);
    });
    container.appendChild(btn);
  }
}

// Clamp the menu inside the viewport and pick the submenu open-direction.
function positionTerminalMenu(menu, px, py) {
  menu.style.position = 'fixed';
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let x = px;
  let y = py;
  if (x + mw > window.innerWidth) x = Math.max(0, window.innerWidth - mw - 4);
  if (y + mh > window.innerHeight) y = Math.max(0, window.innerHeight - mh - 4);
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
}

function showTerminalContextMenu(event, ctx) {
  closeTerminalContextMenu();
  const hasSelection = !!(ctx.terminal && ctx.terminal.hasSelection && ctx.terminal.hasSelection());
  const sessionId = ctx.sessionId;
  const projectPath = ctx.projectPath
    || (typeof sessionMap !== 'undefined' && sessionId ? (sessionMap.get(sessionId)?.projectPath || null) : null);
  const fullCtx = { ...ctx, projectPath };
  // Offer "Open in external editor" only when the user has configured one (#69).
  const externalEditor = typeof appGlobalSettings !== 'undefined'
    && !!(appGlobalSettings.externalEditorCommand && String(appGlobalSettings.externalEditorCommand).trim());

  // Synchronous base render; the bookmark toggle label and Variables submenu are
  // filled in a tick later once their DB lookups resolve (enhanceTerminalMenu).
  const menu = document.createElement('div');
  menu.className = 'popover terminal-context-menu';
  renderMenuItems(menu, buildTerminalMenuItems({ linkUri: ctx.linkUri, hasSelection, externalEditor }), fullCtx);
  document.body.appendChild(menu);
  positionTerminalMenu(menu, event.clientX, event.clientY);

  activeTerminalMenu = menu;
  activeTerminalMenuSessionId = ctx.sessionId;
  // Defer listener registration so the originating event doesn't immediately close it.
  setTimeout(() => {
    document.addEventListener('mousedown', onTerminalMenuClickOutside, true);
    document.addEventListener('keydown', onTerminalMenuKey, true);
  }, 0);

  enhanceTerminalMenu(menu, fullCtx, { hasSelection, linkUri: ctx.linkUri, externalEditor, x: event.clientX, y: event.clientY });
}

// Fill in the Variables submenu once the async DB lookup resolves, if the same
// menu is still open. No-op when there are no variables (e.g. the api bindings
// are absent under test).
async function enhanceTerminalMenu(menu, ctx, base) {
  let variables = [];
  try {
    variables = await fetchMenuVariables(ctx.projectPath);
  } catch { return; }
  if (activeTerminalMenu !== menu) return; // closed or replaced while awaiting
  if (!variables.length) return;
  menu.replaceChildren();
  renderMenuItems(menu, buildTerminalMenuItems({
    linkUri: base.linkUri, hasSelection: base.hasSelection, externalEditor: base.externalEditor, variables,
  }), ctx);
  positionTerminalMenu(menu, base.x, base.y);
}

// The hotkey's variable picker used to live here — a context menu at the caret (#89). It moved to
// terminal/variable-palette.js (#207), which anchors in the terminal's lower half and takes the
// keyboard. The right-click Variables submenu above is unaffected and still uses this file's
// fetchMenuVariables + insert-variable action.

// --- Selection action bar (mode 'action-bar', #88) ---
// A small floating toolbar that appears above a fresh text selection (Office-
// style), offering the selection actions. Reuses runTerminalMenuAction, so no
// duplicated effect logic. Right-click still pastes (over a link → the menu),
// wired in setupTerminalContextMenu.
let activeSelectionBar = null;
let activeSelectionBarSessionId = null;

function closeSelectionBar() {
  if (activeSelectionBar) {
    activeSelectionBar.remove();
    activeSelectionBar = null;
    activeSelectionBarSessionId = null;
  }
}
// Called from destroySession so a torn-down terminal's bar can't act on a
// disposed xterm instance.
function closeSelectionBarForSession(sessionId) {
  if (activeSelectionBar && activeSelectionBarSessionId === sessionId) closeSelectionBar();
}

// Icon-only buttons; labels are tooltips. Actions dispatch through
// runTerminalMenuAction with the same ctx shape the context menu uses.
const SELECTION_BAR_ACTIONS = [
  { id: 'copy', label: 'Copy', svg: '<path d="M9 9h9v9H9z"/><path d="M6 15H4V4h11v2"/>' },
  { id: 'create-task', label: 'Create task', svg: '<path d="M9 11l3 3L20 6"/><path d="M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/>' },
];

function showSelectionBar(px, py, ctx) {
  closeSelectionBar();
  const bar = document.createElement('div');
  bar.className = 'terminal-selection-bar';
  for (const a of SELECTION_BAR_ACTIONS) {
    const btn = document.createElement('button');
    btn.className = 'terminal-selection-bar-btn';
    btn.title = a.label;
    btn.setAttribute('aria-label', a.label);
    btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${a.svg}</svg>`;
    // mousedown default would blur the terminal and drop the selection before
    // the action reads it — prevent it so getSelection() still works on click.
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => { runTerminalMenuAction(a.id, ctx); closeSelectionBar(); });
    bar.appendChild(btn);
  }
  document.body.appendChild(bar);
  // Position centered above the selection end, clamped; flip below if no room.
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  let x = px - bw / 2;
  let y = py - bh - 8;
  if (x < 4) x = 4;
  if (x + bw > window.innerWidth - 4) x = window.innerWidth - bw - 4;
  if (y < 4) y = py + 16;
  bar.style.left = x + 'px';
  bar.style.top = y + 'px';
  activeSelectionBar = bar;
  activeSelectionBarSessionId = ctx.sessionId;
}

// Wire a terminal container's right-click to the configured behavior. Called
// from createTerminalEntry. getHoveredLinkUri returns the URI of the link the
// cursor is currently over (tracked via the link hover/leave callbacks), or
// null.
function setupTerminalContextMenu(container, terminal, getSessionId, getHoveredLinkUri) {
  // Swallow the right mouse BUTTON itself (mousedown/mouseup/auxclick) in the
  // capture phase so xterm never processes it. Two bugs otherwise:
  //   1. xterm clears the active selection on the right-button mousedown, so the
  //      context menu sees hasSelection()===false and omits "Copy".
  //   2. with application mouse-reporting on (Claude's TUI), xterm forwards the
  //      right button to the program, which surfaces as a stray paste — the
  //      native behavior runs even though our menu is shown.
  // stopPropagation (no preventDefault) keeps xterm's descendant handlers from
  // firing while still letting the OS emit the `contextmenu` event we handle
  // below. 'default' mode leaves xterm's native handling untouched.
  const swallowRightButton = (e) => {
    if (e.button !== 2) return;
    if (terminalRightClickMode === 'default') return;
    e.stopPropagation();
  };
  container.addEventListener('mousedown', swallowRightButton, { capture: true });
  container.addEventListener('mouseup', swallowRightButton, { capture: true });
  container.addEventListener('auxclick', swallowRightButton, { capture: true });

  container.addEventListener('contextmenu', (e) => {
    if (e.target.closest && e.target.closest('.session-sidebar')) return; // not the terminal's right click
    if (terminalRightClickMode === 'default') return; // let xterm handle it natively
    // Capture-phase preventDefault + stopPropagation: xterm's contextmenu
    // listener is on a descendant element, so stopping here keeps it from
    // running (and suppresses any native menu).
    e.preventDefault();
    e.stopPropagation();
    if (terminalRightClickMode === 'none') return;
    // Copy-on-right-click (Windows/PuTTY convention). The right-button mousedown was swallowed above,
    // so the selection is still intact here.
    if (terminalRightClickMode === 'copy-paste') {
      if (terminal.hasSelection && terminal.hasSelection()) {
        window.api.writeClipboard(terminalCopyText(terminal));
        if (terminal.clearSelection) terminal.clearSelection();
      } else {
        window.api.readClipboard().then((t) => { if (t) pasteIntoTerminal(terminal, getSessionId(), t); }).catch(() => {});
      }
      terminal.focus(); // the swallowed right-button never focused the terminal
      return;
    }
    // In `copy-on-select` the selection was already copied when it was made, so the right button has
    // one job and does it whether or not something is selected — the X11 split, where the two halves
    // never contend for the same click.
    if (terminalRightClickMode === 'paste' || terminalRightClickMode === 'copy-on-select') {
      window.api.readClipboard().then((t) => { if (t) pasteIntoTerminal(terminal, getSessionId(), t); }).catch(() => {});
      terminal.focus();
      return;
    }
    // 'action-bar' (#88): right-click over a link → the context menu (so file/URL
    // actions stay reachable); otherwise paste. Selection actions live in the
    // floating bar wired below.
    if (terminalRightClickMode === 'action-bar') {
      const linkUri = getHoveredLinkUri();
      if (linkUri) {
        showTerminalContextMenu(e, { terminal, sessionId: getSessionId(), linkUri });
        return;
      }
      window.api.readClipboard().then((t) => { if (t) pasteIntoTerminal(terminal, getSessionId(), t); }).catch(() => {});
      terminal.focus();
      return;
    }
    // 'menu' (default)
    showTerminalContextMenu(e, {
      terminal,
      sessionId: getSessionId(),
      linkUri: getHoveredLinkUri(),
    });
  }, { capture: true });

  // Copy on selection (#464): a left-button release that leaves a selection puts it on the clipboard.
  //
  // The selection is deliberately NOT cleared — it is the only thing on screen saying what was copied,
  // and clearing it here would also fight the action bar in the mode next door. Deferred a tick for the
  // same reason that one is: xterm finalises the selection after this mouseup.
  container.addEventListener('mouseup', (e) => {
    if (e.button !== 0 || terminalRightClickMode !== 'copy-on-select') return;
    if (e.target.closest && e.target.closest('.session-sidebar')) return; // a click there selected nothing here
    setTimeout(() => {
      if (!terminal.hasSelection || !terminal.hasSelection()) return;
      const text = terminalCopyText(terminal);
      // A selection of nothing but whitespace is a stray drag, not a copy — and overwriting the
      // clipboard with it would lose whatever the user was about to paste.
      if (text && text.trim()) window.api.writeClipboard(text);
    }, 0);
  });

  // Selection action bar (#88): on a left-button mouseup that leaves a selection,
  // pop the bar above the release point. Only in 'action-bar' mode.
  container.addEventListener('mouseup', (e) => {
    if (e.button !== 0 || terminalRightClickMode !== 'action-bar') return;
    if (e.target.closest && e.target.closest('.session-sidebar')) return; // a click there selected nothing here
    const px = e.clientX;
    const py = e.clientY;
    // Defer so xterm has finalized the selection for this mouseup.
    setTimeout(() => {
      if (terminal.hasSelection && terminal.hasSelection() && terminal.getSelection().trim()) {
        showSelectionBar(px, py, { terminal, sessionId: getSessionId() });
      }
    }, 0);
  });
  // Hide the bar when the selection is cleared (new click, deselect, program clear).
  if (typeof terminal.onSelectionChange === 'function') {
    terminal.onSelectionChange(() => {
      if (activeSelectionBar && (!terminal.hasSelection || !terminal.hasSelection())) closeSelectionBar();
    });
  }
  // Hide on scroll — the anchor point would otherwise drift off the selection.
  if (typeof terminal.onScroll === 'function') terminal.onScroll(() => closeSelectionBar());
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    fileUriToPath,
    classifyLinkUri,
    buildTerminalMenuItems,
    pasteIntoTerminal,
    insertResolvedText,
    runTerminalMenuAction,
    showTerminalContextMenu,
    closeTerminalContextMenu,
    closeTerminalContextMenuForSession,
    setupTerminalContextMenu,
    // Test seam: in the renderer the mode is a shared global set by app.js's
    // window._applyTerminalRightClick; under require() it's module-scoped.
    _setTerminalRightClickMode: (m) => { terminalRightClickMode = m; },
    // The stored value → the mode that runs (#464), and the list of modes that exist. Pure, so the
    // settings list can be checked against it without a DOM.
    resolveRightClickMode,
    RIGHT_CLICK_MODES,
  };
}
