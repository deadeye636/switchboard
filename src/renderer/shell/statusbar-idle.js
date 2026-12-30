// The idle maintenance switch in the status bar (#989, spec 45): left of the zoom buttons, Auto or Off for every session
// at once. Main holds the value (`src/app/idle-maintenance.js`) and ends Off by itself when the user is back at the
// machine; this file draws it and sends the click. It is hidden where idle maintenance is not in use.
//
//   preload      agent.idlePauseState, agent.setIdlePaused, agent.onIdlePauseChanged
//   app.js       reapplyGlobalSettings calls `refreshIdleSwitch`, because the global mode decides whether it is shown
//   index.html   #status-bar-idle, the first child of #status-bar-zoom
//   document     dispatches `idle-pause-changed`, heard by an open idle popover (session/conversation-view.js)
//
// UMD: `idleSwitchView` is pure and tested in node; the DOM wiring runs only where `document` exists.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  /** What the button shows for main's `{ paused, inUse }`. */
  function idleSwitchView(state) {
    const paused = Boolean(state && state.paused);
    return {
      hidden: !paused && !(state && state.inUse),
      paused,
      label: paused ? 'Idle: Off' : 'Idle: Auto',
      title: paused
        ? 'Idle maintenance is off in every session. It is back on when you return to the machine. Click to turn it on now.'
        : 'Idle maintenance follows your settings. Click to turn it off in every session until you return to the machine.',
    };
  }

  let paused = false;

  function render(state) {
    const btn = document.getElementById('status-bar-idle');
    if (!btn || !state) return;
    const view = idleSwitchView(state);
    paused = view.paused;
    btn.hidden = view.hidden;
    btn.textContent = view.label;
    btn.title = view.title;
    btn.setAttribute('aria-label', `${view.label}. ${view.title}`);
    btn.classList.toggle('statusbar-idle-off', view.paused);
  }

  function refreshIdleSwitch() {
    const ask = window.api?.agent?.idlePauseState;
    if (!ask) return;
    Promise.resolve(ask()).then(render).catch(() => { /* the next change is pushed */ });
  }

  function initDom() {
    const btn = document.getElementById('status-bar-idle');
    if (!btn) return;
    btn.addEventListener('click', () => {
      Promise.resolve(window.api.agent.setIdlePaused(!paused)).then(render).catch(() => { /* the button keeps the value in force */ });
    });
    window.api?.agent?.onIdlePauseChanged?.((state) => {
      render(state);
      document.dispatchEvent(new CustomEvent('idle-pause-changed'));
    });
    refreshIdleSwitch();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initDom);
    else initDom();
  }

  return { idleSwitchView, refreshIdleSwitch };
});
