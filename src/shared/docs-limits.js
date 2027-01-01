// How much the documentation tools index (#1005, spec 59): the three limits a user can set, globally and per project, with
// their defaults and ranges. The settings window builds its fields from this list, main takes the defaults and cuts what is
// saved, and the index worker cuts again what it is sent, so a stored value is never trusted.
//
// The upper bounds are measured, not guessed: at all three together the worker stays inside its memory and time limits
// (`src/app/docs-reader.js`, figures in spec 59). Raise one only with a new measurement, with texts past Latin-1 that reach it.
//
// Loaded as a classic <script> in settings.html AND require()-d by the main process, the worker and the tests.

const DOCS_LIMITS = [
  { key: 'docsMaxFiles', limit: 'maxFiles', unit: 1, fallback: 5000, min: 100, max: 10000 },
  { key: 'docsMaxTotalMB', limit: 'maxTotalBytes', unit: 1024 * 1024, fallback: 32, min: 1, max: 64 },
  { key: 'docsMaxSections', limit: 'maxSections', unit: 1, fallback: 40000, min: 1000, max: 100000 },
];

/** A setting's value as a whole number inside its range; anything that is not a number is the default. */
function docsLimitValue(key, value) {
  const { fallback, min, max } = DOCS_LIMITS.find((l) => l.key === key);
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

/** The index's limits from a settings object: `{ maxFiles, maxTotalBytes, maxSections }`. */
function docsIndexLimits(settings) {
  return Object.fromEntries(DOCS_LIMITS.map((l) => [l.limit, docsLimitValue(l.key, (settings || {})[l.key]) * l.unit]));
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DOCS_LIMITS, docsLimitValue, docsIndexLimits };
}
