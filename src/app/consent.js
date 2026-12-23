'use strict';
// A question an agent's action puts to the user: allow once, always allow, deny (#952, spec 52; made to be shared with #954).
//
// One box at a time in the app, a bounded queue, a deadline. "Once" and "deny" are kept in memory for the session that
// asked and end with it; "always" is written by the caller's own `write`. What the question is about is an opaque
// `subject` here: this module knows no browser, no host and no list. The caller looks at its lists first, so what the user
// put on a list beats what they answered before.
//
// The door to the window is `project-access.js`'s (`electronParts`), which draws the box in the app's own style.
//
// ctx: askUser({ window, title, message, detail, buttons, defaultId, cancelId, signal }) -> { response }, windowUsable(window),
// isQuitting(), log, optionally setTimer / clearTimer / timeoutMs. Electron-free, db-free, names no backend.

const TIMEOUT_MS = 45000; // a tool call may end at 60 s (spec 51), so the answer has to come before
const MAX_WAITING = 5;

// Whether the action may go ahead, and the word for what happened (the flow and the log use it).
const PASS = new Set(['once', 'always', 'earlier', 'granted', 'allowed']);

function createConsent(ctx) {
  const log = ctx.log || { info() {}, warn() {} };
  const setTimer = ctx.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
  const clearTimer = ctx.clearTimer || clearTimeout;
  const timeoutMs = ctx.timeoutMs || TIMEOUT_MS;
  let down = false;
  let turn = Promise.resolve();
  let waiting = 0;
  const open = new Set(); // every question not settled yet, for shutdown

  function forSession({ getWindow, tag } = {}) {
    const answers = new Map(); // subject -> 'once' | 'deny'
    const asking = new Map(); // subject -> the promise calls about the same subject share
    let released = false;

    async function show(q, control) {
      if (down || released || ctx.isQuitting()) return { answer: 'ended' };
      if (control.expired) return { answer: 'no-answer' };
      // The lists may have changed while this waited its turn.
      if (q.recheck && q.recheck()) return { answer: 'granted' };
      const window = getWindow();
      if (!window || !ctx.windowUsable(window)) return { answer: 'no-window' };
      const always = q.always || [];
      const buttons = [q.okLabel || (q.every ? 'Allow' : 'Allow once'), ...always.map((a) => a.label), 'Deny'];
      const deny = buttons.length - 1;
      let picked;
      try {
        picked = await Promise.race([
          ctx.askUser({ window, title: q.title, message: q.message, detail: q.detail, buttons, defaultId: deny, cancelId: deny, signal: control.abort.signal }),
          control.ended,
        ]);
      } catch { return { answer: 'no-window' }; }
      if (down || released) return { answer: 'ended' };
      if (control.expired) return { answer: 'no-answer' };
      const i = picked ? picked.response : deny;
      if (q.every) return { answer: i === 0 ? 'allowed' : 'deny' };
      if (i === 0) { answers.set(q.subject, 'once'); return { answer: 'once' }; }
      if (i > 0 && i < deny) {
        const wrote = always[i - 1].write();
        // The user said yes; a list that could not be written only means the question comes again.
        if (!wrote || wrote.ok !== true) { log.warn(`[consent] ${tag || ''} "always" could not be stored`); answers.set(q.subject, 'once'); }
        return { answer: 'always', scope: always[i - 1].scope };
      }
      answers.set(q.subject, 'deny');
      return { answer: 'deny' };
    }

    /**
     * `every`: this very action is asked about and nothing is remembered; its `subject` has to be its own.
     * -> { ok, answer, scope? }; answer: once | always | allowed | earlier | granted | deny | denied-earlier | no-answer | no-window | busy | ended
     */
    function ask(q) {
      const done = (r) => ({ ok: PASS.has(r.answer), ...r });
      const before = q.every ? undefined : answers.get(q.subject);
      if (before) return Promise.resolve(done({ answer: before === 'once' ? 'earlier' : 'denied-earlier' }));
      if (asking.has(q.subject)) return asking.get(q.subject);
      if (down || released) return Promise.resolve(done({ answer: 'ended' }));
      if (waiting >= MAX_WAITING) return Promise.resolve(done({ answer: 'busy' }));
      waiting += 1;
      const control = { abort: new AbortController(), expired: false, stop: null };
      control.ended = new Promise((r) => { control.stop = () => { control.abort.abort(); r(null); }; });
      control.owner = answers;
      open.add(control);
      // The deadline runs from the call, not from the box: it covers the wait for the turn too.
      const timer = setTimer(() => { control.expired = true; control.stop(); }, timeoutMs);
      const mine = turn.then(() => show(q, control)).catch((err) => { log.warn(`[consent] ${err && err.name}`); return { answer: 'no-window' }; });
      turn = mine;
      // A caller whose turn has not come is not kept past its deadline.
      const result = Promise.race([mine, control.ended.then(() => ({ answer: control.expired ? 'no-answer' : 'ended' }))]).then((r) => {
        clearTimer(timer);
        waiting -= 1;
        open.delete(control);
        asking.delete(q.subject);
        log.info(`[consent] ${tag || ''} ${r.answer}`);
        return done(r);
      });
      asking.set(q.subject, result);
      return result;
    }

    function release() {
      released = true;
      answers.clear();
      for (const c of [...open]) if (c.owner === answers) c.stop();
    }

    return { ask, release, /** The user did it themselves (E11). */ allow: (subject) => { if (!released) answers.set(subject, 'once'); } };
  }

  function shutdown() {
    down = true;
    for (const c of [...open]) c.stop();
  }

  return { forSession, shutdown };
}

module.exports = { createConsent, TIMEOUT_MS, MAX_WAITING };
