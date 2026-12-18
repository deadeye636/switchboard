'use strict';
// Backend-owned help for a launch form's fields: model discovery, and notes about a typed option value (#925).
// Kept out of main.js: the core only asks the descriptor; each backend owns how it shells out, caches, parses,
// judges a value and fails.

let ctx = null;

function init(context) {
  ctx = context || {};
}

async function listModels(backendId, search) {
  const registry = ctx && ctx.backends;
  const backend = registry && typeof registry.get === 'function' ? registry.get(backendId) : null;
  if (!backend || typeof backend.listModels !== 'function') {
    return { ok: false, reason: 'This backend does not support model discovery.' };
  }
  try {
    return await backend.listModels({ search });
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

const NOTES_MAX_VALUE = 8192;
const NOTES_MAX = 20;

/**
 * What the backend says about a value typed into one of its fields that declares `notesOnValue` (#925): an
 * array of sentences, `[]` when there is nothing to say or nobody to ask. Never a reason to refuse a save — the
 * form shows the notes and the value is stored as typed. A throw is logged and answers `[]`.
 */
function optionNotes(backendId, fieldId, value) {
  const registry = ctx && ctx.backends;
  const backend = registry && typeof registry.get === 'function' ? registry.get(backendId) : null;
  if (!backend || typeof backend.optionNotes !== 'function') return [];
  const field = (backend.configFields || []).find(f => f && f.id === fieldId);
  if (!field || field.notesOnValue !== true) return [];
  const text = String(value == null ? '' : value);
  if (text.length > NOTES_MAX_VALUE) return [];
  try {
    const notes = backend.optionNotes(fieldId, text);
    return Array.isArray(notes) ? notes.filter(n => typeof n === 'string' && n).slice(0, NOTES_MAX) : [];
  } catch (err) {
    if (ctx.log) ctx.log.warn(`[backend-option-notes] ${backendId}.${fieldId}: ${(err && err.message) || err}`);
    return [];
  }
}

function registerIpc(ipc) {
  ipc.handle('backend-list-models', (_event, backendId, search) => listModels(backendId, search));
  ipc.handle('backend-option-notes', (_event, backendId, fieldId, value) => optionNotes(backendId, fieldId, value));
}

module.exports = { init, registerIpc, listModels, optionNotes };
