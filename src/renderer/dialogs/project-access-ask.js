// project-access-ask.js — the cross-project access question, drawn in this window (#918, spec 51 O4, O16).
//
// Main asks when a session names another project it has no grant for (`electronParts` in src/app/project-access.js).
// The question is drawn here with the app's own dialog kit, in the window that shows the caller's session, so it looks
// like the rest of the app and `scripts/drive-app.js` can press its buttons. Three channels, all on `window.api`
// (src/preload.js): `onProjectAccessAsk` ({ id, message, detail, buttons }), `onProjectAccessAskCancel` (id) and
// `answerProjectAccessAsk` (id, index).
//
// Since #952 the browser's question about an address comes the same way (`consent.js`), with a title of its own and four
// buttons: allow once, always in this project, always everywhere, deny.
//
// What it promises:
//   - the buttons are the ones main sent, in main's order; the first allows, the last denies.
//     The kit draws them as confirm / secondary / (tertiary) / cancel; the answer is main's index again.
//   - Deny is where the caret opens, so a reflexive Enter on it denies; Enter with the focus anywhere else (the page after a
//     click beside the box) does nothing (`enterConfirms: false`). Escape is Deny. A click beside the box does nothing:
//     the user answers on purpose.
//   - a cancel push (the deadline, the caller ending, quitting) closes the box and sends NO answer; main has settled.
//   - the box carries `data-project-access-ask="<id>"` on its overlay, which is the hook for the click test.
// Reads and names no backend. Every string is set as text by the kit. Needs `showControlDialog` (control-dialogs.js) at
// call time, not at load.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const exported = factory();
    Object.assign(root, exported);
    if (root.api) exported.bindProjectAccessAsk(root.api, (opts) => root.showControlDialog(opts));
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const TITLE = 'Project access';

  /** The kit's result -> the index main sent the buttons in. Anything but an affirmative answer is Deny, the last one. */
  function answerIndex(result, count = 3) {
    if (result === true) return 0;
    if (result === 'secondary' && count > 2) return 1;
    if (result === 'tertiary' && count === 4) return 2;
    return count - 1;
  }

  /**
   * Listen for asks on `api` and draw each with `show` (the dialog kit). Returns a function that stops listening and
   * closes what is open. A malformed ask (no id, not two to four buttons) is ignored; main's deadline settles it.
   */
  function bindProjectAccessAsk(api, show) {
    if (!api || typeof api.onProjectAccessAsk !== 'function' || typeof api.answerProjectAccessAsk !== 'function') return () => {};
    const open = new Map(); // id -> AbortController

    const offAsk = api.onProjectAccessAsk((ask) => {
      if (!ask || typeof ask.id !== 'string' || !ask.id || open.has(ask.id)) return;
      const buttons = Array.isArray(ask.buttons) ? ask.buttons.map(String) : [];
      const count = buttons.length;
      if (count < 2 || count > 4) return;
      const id = ask.id;
      const control = new AbortController();
      open.set(id, control);
      const message = [ask.message, ask.detail].filter((t) => typeof t === 'string' && t).join(' ');
      const done = show({
        title: typeof ask.title === 'string' && ask.title ? ask.title : TITLE,
        message,
        confirmLabel: buttons[0],
        ...(count > 2 ? { secondaryLabel: buttons[1] } : {}),
        ...(count === 4 ? { tertiaryLabel: buttons[2] } : {}),
        cancelLabel: buttons[count - 1],
        initialFocus: 'cancel',
        dismissible: false,
        enterConfirms: false,
        escapeDismisses: true,
        signal: control.signal,
      });
      // The box is in the document now (the kit builds it before it returns): tag it for the click test.
      const boxes = document.querySelectorAll('.control-dialog');
      const mine = boxes.length ? boxes[boxes.length - 1].parentElement : null;
      if (mine) mine.setAttribute('data-project-access-ask', id);
      Promise.resolve(done).then((result) => {
        // Withdrawn by main: it has settled the call itself, so there is nothing to answer.
        if (control.signal.aborted || open.get(id) !== control) return;
        open.delete(id);
        try { Promise.resolve(api.answerProjectAccessAsk(id, answerIndex(result, count))).catch(() => {}); } catch { /* main settles at the deadline */ }
      }, () => { open.delete(id); });
    });

    const offCancel = typeof api.onProjectAccessAskCancel === 'function'
      ? api.onProjectAccessAskCancel((id) => {
        const control = open.get(id);
        if (!control) return;
        open.delete(id);
        control.abort();
      })
      : () => {};

    return function unbind() {
      if (typeof offAsk === 'function') offAsk();
      if (typeof offCancel === 'function') offCancel();
      for (const control of open.values()) control.abort();
      open.clear();
    };
  }

  return { bindProjectAccessAsk, projectAccessAnswerIndex: answerIndex };
});
