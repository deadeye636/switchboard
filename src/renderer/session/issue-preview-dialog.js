// session/issue-preview-dialog.js — one forge issue, read-only, in an overlay above the session (#950, spec 42).
//
// The session sidebar's preview button opens it. It shows at once and fills when the issue was read, because the read
// starts a CLI. The text is someone else's Markdown: `foreignMarkdownHtml` (views/viewer-panel.js) is the only way it
// reaches the DOM, the same one the file panel uses for it.
//
// Nothing is held here, so Escape, a click on the backdrop and × all close it. The body takes the caret, so the arrow
// keys scroll. × stands first and "Open as tab" last: the Tab trap cycles between a dialog's first and last button, and
// the links of the text lie between them.
//
// Free globals read at call time: trapControlDialogFocus, controlDialogId (dialogs/control-dialogs.js), escapeHtml
// (lib/utils.js), foreignMarkdownHtml (views/viewer-panel.js).

/**
 * @param {object} opts
 * @param {string} opts.title
 * @param {() => Promise<{ok: boolean, message?: string, name?: string, content?: string}>} opts.load
 * @param {(doc: {name: string, content: string}) => void} opts.openTab
 * @param {() => void} [opts.onClose]  after it closed, unless the text went to a tab
 */
async function showIssuePreviewDialog({ title, load, openTab, onClose }) {
  const titleId = controlDialogId('issue-preview-title');
  const noteId = controlDialogId('issue-preview-note');
  const overlay = document.createElement('div');
  overlay.className = 'control-dialog-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'control-dialog issue-preview-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', titleId);
  dialog.setAttribute('aria-describedby', noteId);
  dialog.innerHTML = `
    <div class="issue-preview-head"><h3 id="${titleId}">${escapeHtml(title)}</h3><button type="button" class="ssb-head-btn issue-preview-close" title="Close" aria-label="Close">&times;</button></div>
    <div class="servers-count" id="${noteId}">Read-only. Links open in your browser.</div>
    <div class="markdown-preview issue-preview-body" tabindex="0" role="document" aria-busy="true"><p>Loading…</p></div>
    <div class="control-dialog-actions"><button type="button" class="issue-preview-tab" disabled>Open as tab</button></div>`;
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  const releaseFocus = trapControlDialogFocus(overlay, dialog);
  const body = dialog.querySelector('.issue-preview-body');
  const tabBtn = dialog.querySelector('.issue-preview-tab');
  body.focus();

  let closed = false;
  function close(after, viaKey = false) {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    const done = () => { releaseFocus(); if (after) after(); };
    // The key that closed it still has its keyup to come; the caret goes back after that (#918).
    if (viaKey) setTimeout(done, 0);
    else done();
  }
  function onKey(event) {
    // With "Open as tab" disabled, × is the only button and stands before the body: Tab would leave the dialog.
    if (event.key === 'Tab' && !event.shiftKey && tabBtn.disabled && event.target === body) {
      event.preventDefault();
      dialog.querySelector('.issue-preview-close').focus();
      return;
    }
    if (event.key !== 'Escape') return;
    // Only the topmost dialog answers the keyboard, as in control-dialogs.js.
    const overlays = document.querySelectorAll('.control-dialog-overlay');
    if (overlays[overlays.length - 1] !== overlay) return;
    event.preventDefault();
    close(onClose, true);
  }
  document.addEventListener('keydown', onKey);
  // A selection dragged out of the dialog ends in a click on the backdrop too, so the press has to start there.
  let pressedOutside = false;
  overlay.addEventListener('mousedown', (e) => { pressedOutside = e.target === overlay; });
  overlay.addEventListener('click', (e) => { if (e.target === overlay && pressedOutside) close(onClose); });
  dialog.querySelector('.issue-preview-close').addEventListener('click', () => close(onClose));

  let doc;
  try { doc = await load(); } catch { doc = null; }
  if (closed) return;
  body.removeAttribute('aria-busy');
  if (!doc || !doc.ok) {
    body.innerHTML = `<p>${escapeHtml((doc && doc.message) || 'The issue could not be read.')}</p>`;
    return;
  }
  body.innerHTML = foreignMarkdownHtml(doc.content);
  tabBtn.disabled = false;
  tabBtn.addEventListener('click', () => close(() => openTab({ name: doc.name, content: doc.content })));
}
