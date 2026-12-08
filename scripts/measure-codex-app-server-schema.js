// Check which Codex versions offer what a native Codex backend needs from app-server (#734): the list is `NEEDED` in
// `scripts/extract-codex-app-server-schema.js`, which also generates each version's schema (no account, no model turn). A
// version that passes here can still be refused by the server at its first turn: that half is
// `scripts/measure-codex-app-server.js`.
//
// Usage: node scripts/measure-codex-app-server-schema.js --out=<dir> <version|installed>...
//   --out      Where the schemas go, two folders per version (`<dir>/schema-<version>` and `…-experimental`). Existing
//              ones are reused.
//   versions   x.y.z runs `npx -y @openai/codex@<version>`; `installed` runs the Codex the native backend would start.
//
// Prints one line per version: what is missing, what takes the experimental capability, and the type of `ThreadSource`.
// Names only. The last measurement is in `docs/backend-formats.md` (Codex, "Driving a thread over app-server (#734)").
'use strict';

const path = require('path');
const { extractVersion, missingFrom, experimentalNeeds } = require('./extract-codex-app-server-schema');

const args = process.argv.slice(2);
const outArg = args.find((a) => a.startsWith('--out='));
const versions = args.filter((a) => !a.startsWith('--'));
if (!outArg || !versions.length || versions.some((v) => v !== 'installed' && !/^\d+\.\d+\.\d+$/.test(v))) {
  console.error('Usage: node scripts/measure-codex-app-server-schema.js --out=<dir> <version|installed>...');
  process.exit(1);
}
const OUT = path.resolve(outArg.slice('--out='.length));

(async () => {
  for (const version of versions) {
    const { extracted, error } = await extractVersion(version, OUT);
    if (error) { console.log(JSON.stringify({ version, error })); continue; }
    const ts = extracted.definitions.ThreadSource;
    const threadSource = !ts ? 'absent' : Array.isArray(ts.enum) ? `enum ${ts.enum.join('|')}` : ts.type ?? `other ${JSON.stringify(ts).slice(0, 120)}`;
    console.log(JSON.stringify({ version, missing: missingFrom(extracted), experimental: experimentalNeeds(extracted), threadSource }));
  }
})();
