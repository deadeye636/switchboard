// backends/codex/config-keys.js — which `-c key=value` overrides Codex still takes (#925).
//
// Codex 0.175.0 (upstream #65357) deprecated `-c` / `--config` and limited it to a table of legacy keys; any other
// key makes the CLI refuse to start ("unknown configuration field `x` for -c/--config"), measured on 0.179.0 for
// `codex`, `codex exec` and `codex resume`. `codex app-server` (Codex (GUI)) skips that check. The table is
// `legacy-config-fields.json`, generated from upstream by `scripts/codex-legacy-fields.js` and naming the release it
// came from; regenerate it there, do not edit it.
//
// The lookup is upstream's own (`legacy_field` in `codex-rs/utils/cli/src/config_override.rs`): the dotted key is
// walked one segment at a time, a segment must be one of the fields its parent lists, `*` in that list matches any
// map key, and a parent whose list is `**` holds an opaque value below which nothing is checked. Only the KEY of
// an entry is checked here; the keys inside an inline-table value (`x={a=1}`) are not, and Codex reports those
// itself at start.
'use strict';

const table = require('./legacy-config-fields.json');

/** `use_legacy_landlock` is an alias Codex rewrites before the check. */
function canonicalKey(key) {
  return key === 'use_legacy_landlock' ? 'features.use_legacy_landlock' : key;
}

/** The full dotted path as Codex' table spells it, or null when a segment is not in the table. */
function legacyPath(key) {
  let parent = '';
  for (const segment of canonicalKey(String(key)).split('.')) {
    const listed = table.fields[parent] || '';
    if (listed === '**') return parent;
    const names = listed.split(' ').filter(Boolean);
    const name = names.includes(segment) ? segment : (names.includes('*') ? '*' : null);
    if (name == null) return null;
    parent = parent ? `${parent}.${name}` : name;
  }
  return parent;
}

/**
 * The entries of a `configOverrides` value Codex 0.175+ refuses through `-c`, as `{ entry, key }`. The value is
 * split the way `buildLaunch` splits it, so an entry here is exactly one `-c` argument of the launch. An entry
 * with no `=` is not judged: Codex refuses it as a syntax error of its own, on every version.
 */
function refusedOverrides(value, split) {
  const out = [];
  for (const entry of split(value)) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    if (key && legacyPath(key) == null) out.push({ entry, key });
  }
  return out;
}

module.exports = { legacyPath, refusedOverrides, TABLE_REF: table.ref };
