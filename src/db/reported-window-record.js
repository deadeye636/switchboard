// The shape of the context window a CLI reported for a session (`session_meta.reportedWindow`, #931, spec 28). Pure and outside the
// store, so the sidebar's build and a test read it without opening a database.
'use strict';

/** The stored form of a reported window (`session_meta.reportedWindow`, JSON text) -> `{ model, windowTokens, at }` or null (`at`: when, in ms). */
function readReportedWindow(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const r = JSON.parse(text);
    return r && typeof r.model === 'string' && r.model && Number.isInteger(r.windowTokens) && r.windowTokens > 0 && Number.isFinite(r.at) ? { model: r.model, windowTokens: r.windowTokens, at: r.at } : null;
  } catch { return null; }
}

module.exports = { readReportedWindow };
