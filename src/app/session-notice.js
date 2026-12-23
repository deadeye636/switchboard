'use strict';
// How the app says something to a session that is running, on its own account (#912): one short message that starts a turn
// there. Two ways exist and the descriptor says which: a session driven over a pipe has the app's own message queue
// (`agentRpc.queueAppTurn`, #941); a terminal session has one only where its CLI offers a way in from outside, which is the
// backend's `messageRunningSession` hook. Neither: `null`, and the caller words its answer without promising a message.
//
// Never by typing into the terminal: that lands in a draft the user may be writing.
//
// Electron-free, db-free, no IPC, names no backend.

/**
 * @param {object} deps
 *   backend       the descriptor
 *   getSessionId  () => the session's id NOW (a runtime may have re-keyed it since the launch)
 *   getEnv        () => the session's resolved environment, asked when a message is sent
 *   agentRpc      { queueAppTurn, recheckAppTurns }
 *   quitting      () => boolean
 *   log           electron-log
 * @returns {{ send: (text: string, wanted?: () => boolean) => void, recheck: () => void } | null}
 *   `wanted` is asked again right before the message goes out. `send` never throws.
 */
function createSessionNotice({ backend, getSessionId, getEnv, agentRpc, quitting = () => false, log } = {}) {
  const say = (level, text) => { try { if (log && log[level]) log[level](`[session-notice] ${text}`); } catch { /* no log */ } };
  const stillWanted = (wanted) => { try { return !quitting() && (typeof wanted !== 'function' || wanted() !== false); } catch { return false; } };

  if (backend && backend.transport) {
    if (!agentRpc || typeof agentRpc.queueAppTurn !== 'function') return null;
    return {
      send(text, wanted) {
        try {
          if (!stillWanted(wanted)) return;
          const res = agentRpc.queueAppTurn(getSessionId(), { text, wanted });
          if (!res || res.ok !== true) say('info', `the session takes no message (${(res && res.error) || 'no answer'})`);
        } catch (err) { say('warn', `a message could not be queued: ${err && err.name}`); }
      },
      recheck() {
        try { if (typeof agentRpc.recheckAppTurns === 'function') agentRpc.recheckAppTurns(getSessionId()); } catch (err) { say('warn', `the waiting messages could not be looked at: ${err && err.name}`); }
      },
    };
  }

  if (backend && typeof backend.messageRunningSession === 'function') {
    return {
      send(text, wanted) {
        if (!stillWanted(wanted)) return;
        Promise.resolve()
          .then(() => backend.messageRunningSession({ sessionId: getSessionId(), text, env: getEnv(), wanted: () => stillWanted(wanted) }))
          .then((res) => {
            if (res && res.ok) say('info', 'a message was handed to the session\'s CLI');
            else say('warn', `the CLI did not take a message: ${(res && res.reason) || 'no answer'}`);
          })
          .catch((err) => say('warn', `a message could not be sent: ${err && err.name}`));
      },
      recheck() { /* the CLI holds what it was given */ },
    };
  }
  return null;
}

module.exports = { createSessionNotice };
