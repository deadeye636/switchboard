'use strict';
// The addresses the built-in browser may open without a question, and the ones it never opens (#952, spec 52 E2).
//
// Stored as `browserAccess: { allow, block }` in the global settings and in a project's own blob (the owner's, so a
// worktree shares it). This module is the key's one writer: a settings Save sends a whole blob built before a question was
// answered, so `settings.js` puts the stored value back on every write the renderer asks for (as with `mcpAccess`, spec 51 P8).
//
// ctx: getProjectBlob(owner), persistProjectBlob(owner, value), getGlobalSettings(), mergeGlobalSettings(partial),
// notifyChanged(), log. Electron-free, db-free, names no backend.

const { browserAddress, browserLists, browserVerdict } = require('../shared/browser-address');
const { settingsOwnerPath } = require('../shared/worktree-path');

const KEY = 'browserAccess';
const MAX_ENTRIES = 500;

function createBrowserAccess(ctx) {
  const log = ctx.log || { info() {}, warn() {} };
  const plain = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const blobOf = (projectPath) => plain(projectPath ? ctx.getProjectBlob(settingsOwnerPath(projectPath)) : ctx.getGlobalSettings());
  const lists = (projectPath) => browserLists(blobOf(projectPath)[KEY]);

  /** Read now, on every call: an entry the user removed a moment ago must not count. */
  function verdict(address, projectPath) {
    return browserVerdict(address, projectPath ? lists(projectPath) : null, lists(null));
  }

  /** Add an entry to one list or take it off. An entry is on one list of a scope at most. `projectPath` null = global. */
  function set({ projectPath = null, list, entry, on } = {}) {
    try {
      const address = browserAddress(entry);
      if (!['allow', 'block'].includes(list) || !address.entry) return { ok: false, error: 'That is not a web address.' };
      const next = lists(projectPath);
      for (const name of ['allow', 'block']) next[name] = next[name].filter((e) => e !== address.entry);
      if (on !== false) {
        if (next[list].length >= MAX_ENTRIES) return { ok: false, error: 'The list is full.' };
        next[list].push(address.entry);
        next[list].sort();
      }
      const value = { [KEY]: next };
      if (projectPath) {
        const owner = settingsOwnerPath(projectPath);
        ctx.persistProjectBlob(owner, { ...plain(ctx.getProjectBlob(owner)), ...value });
      } else ctx.mergeGlobalSettings(value);
      try { if (ctx.notifyChanged) ctx.notifyChanged(); } catch { /* a push is a courtesy */ }
      return { ok: true, entry: address.entry };
    } catch (err) {
      log.warn(`[browser] a list could not be written: ${(err && err.code) || (err && err.name)}`);
      return { ok: false, error: 'The change could not be saved.' };
    }
  }

  function registerIpc(ipc) {
    const scope = (a) => (a && typeof a.projectPath === 'string' && a.projectPath ? a.projectPath : null);
    ipc.handle('browser-access-get', (_e, args) => ({ ok: true, ...lists(scope(args)) }));
    ipc.handle('browser-access-set', (_e, args) => set({ ...(args || {}), projectPath: scope(args) }));
  }

  return { lists, verdict, set, registerIpc };
}

module.exports = { createBrowserAccess, KEY, MAX_ENTRIES };
