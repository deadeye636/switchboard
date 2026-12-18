#!/usr/bin/env node
'use strict';

// Writes src/backends/codex/legacy-config-fields.json from Codex' own table of the keys `-c` / `--config` still
// takes (#925). Codex 0.175.0 (upstream #65357) limited `-c` to that table and refuses any other key at startup;
// the table lives in `codex-rs/utils/cli/src/legacy_fields.rs`. Upstream calls it frozen, but it has grown since,
// so the copy names the release it was read from and is regenerated here, never edited by hand.
//
//   node scripts/codex-legacy-fields.js                      read the default release tag through `gh`
//   node scripts/codex-legacy-fields.js --ref rust-v0.180.0  another tag or commit
//   node scripts/codex-legacy-fields.js --file <path>        a local copy of legacy_fields.rs (no network)
//
// The parse is deliberately narrow: the file is one `match path { "a" | "b" => "fields", … _ => "" }`, and an
// arm whose shape it does not recognise stops the script rather than being skipped.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_REF = 'rust-v0.179.0';
const SOURCE = 'openai/codex codex-rs/utils/cli/src/legacy_fields.rs';
const OUT = path.join(__dirname, '..', 'src', 'backends', 'codex', 'legacy-config-fields.json');

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function readSource(ref) {
  const file = argValue('--file');
  if (file) return fs.readFileSync(file, 'utf8');
  const api = `repos/openai/codex/contents/codex-rs/utils/cli/src/legacy_fields.rs?ref=${encodeURIComponent(ref)}`;
  const b64 = execFileSync('gh', ['api', api, '--jq', '.content'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return Buffer.from(b64.replace(/\s+/g, ''), 'base64').toString('utf8');
}

/** `match path { … }` -> { "<path>": "<space-separated fields>" }. */
function parseTable(rust) {
  const start = rust.indexOf('match path {');
  const end = rust.indexOf('_ => ""', start);
  if (start < 0 || end < 0) throw new Error('legacy_fields.rs: no `match path { … _ => "" }` found');
  // A line comment between arms is prose for upstream's readers; no field name contains `//`.
  const body = rust.slice(start + 'match path {'.length, end).replace(/^\s*\/\/.*$/gm, '');
  const fields = {};
  // One arm: a pattern of quoted paths joined by `|`, `=>`, then a string literal or `concat!( literals )`, then `,`.
  const arm = /((?:"[^"]*"\s*\|\s*)*"[^"]*")\s*=>\s*(concat!\(([^)]*)\)|"([^"]*)")\s*,/g;
  let consumed = 0;
  let m;
  while ((m = arm.exec(body))) {
    const between = body.slice(consumed, m.index).trim();
    if (between) throw new Error(`legacy_fields.rs: unrecognised text before an arm: ${between.slice(0, 80)}`);
    consumed = arm.lastIndex;
    const value = m[3] != null
      ? [...m[3].matchAll(/"([^"]*)"/g)].map((s) => s[1]).join('')
      : m[4];
    const words = value.split(/\s+/).filter(Boolean).join(' ');
    for (const p of m[1].matchAll(/"([^"]*)"/g)) fields[p[1]] = words;
  }
  const rest = body.slice(consumed).trim();
  if (rest) throw new Error(`legacy_fields.rs: unrecognised text after the last arm: ${rest.slice(0, 80)}`);
  if (!fields['']) throw new Error('legacy_fields.rs: the root arm ("") is missing');
  return fields;
}

function main() {
  const ref = argValue('--ref') || DEFAULT_REF;
  const fields = parseTable(readSource(ref));
  const sorted = Object.fromEntries(Object.keys(fields).sort().map((k) => [k, fields[k]]));
  const out = { source: SOURCE, ref: argValue('--file') ? `local file (${path.basename(argValue('--file'))})` : ref, fields: sorted };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`Wrote ${path.relative(process.cwd(), OUT)}: ${Object.keys(sorted).length} paths from ${out.ref}.`);
}

if (require.main === module) main();

module.exports = { parseTable };
