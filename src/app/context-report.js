'use strict';
// The context window a CLI reports about its own session at the end of a turn (#931, spec 28).
//
// The binding hook of a terminal carries it (`hooks.js`, the session-bind route). What the report looks like is the
// backend's business (`readContextReport` in its descriptor); this module only keeps the last answer per session, so
// it still counts when the session is not running. Read back through `src/index/context-window.js`.
//
// ctx: backendOf(sessionId) -> descriptor or null, load(sessionId), save(sessionId, { model, windowTokens, at }), notifyChanged(), log.
// Electron-free, db-free, no IPC, names no backend.

function createContextReport(ctx) {
  const log = ctx.log || { debug() {}, warn() {} };

  /** One hook payload. -> true when it told something new. Never throws: a report is no reason to fail a hook. */
  function note(sessionId, payload) {
    try {
      const backend = sessionId ? ctx.backendOf(sessionId) : null;
      const report = backend && typeof backend.readContextReport === 'function' ? backend.readContextReport(payload) : null;
      if (!report) return false;
      const before = ctx.load(sessionId);
      // Stored every time, for its time: only a report as new as the session's last entry speaks for its last turn.
      ctx.save(sessionId, { ...report, at: (ctx.now || Date.now)() });
      if (before && before.model === report.model && before.windowTokens === report.windowTokens) return false;
      log.debug(`[context-report] session=${sessionId} ${report.model} ${report.windowTokens}`);
      ctx.notifyChanged();
      return true;
    } catch (err) {
      log.warn(`[context-report] not kept: ${err && (err.code || err.name)}`);
      return false;
    }
  }

  return { note };
}

module.exports = { createContextReport };
