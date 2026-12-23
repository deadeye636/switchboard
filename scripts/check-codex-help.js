#!/usr/bin/env node
'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findOnPath } = require('../src/backends/file-store');
const codex = require('../src/backends/codex');
const { optionBlocks, auditFlags, auditChoices, plainHelp, launchVariants } = require('./managed-flags');

// What this app SENDS is derived from the descriptor, never listed here (#548) — see managed-flags.js.
// Codex is the backend that shows why the derivation reads the help's own spellings: buildLaunch sends the
// SHORT forms (`-m`, `-a`, `-s`, `-c`), and each is answered through the long one its definition line
// carries. A CLI that drops `-m` while keeping `--model` fails this check, which is the point.
//
// And Codex is why the audit also asks about VALUES (#617): `--ask-for-approval` never moved, so the flag
// half of this check stayed green while two of the four values the Approval field offered were removed from
// the CLI. Both of them killed the session at spawn.

const REQUIRED_COMMANDS = new Set(['resume', 'fork']);
const AUDITED_EXCLUDED = new Set([
  // #537. Unmeasured: "route approval requests through automatic review using the workspace-write sandbox"
  // describes a reviewer nobody here has watched decide anything, and an option is a promise about what it
  // does. Deliberately NOT excluded on a "we do not offer stop-asking-me" stance — this backend already
  // offers `approvalMode: never` and `sandbox: danger-full-access`, so that argument would be one this
  // file does not itself follow. Revisit with a measurement, not with a principle.
  '--approve-for-me',
  '--enable',
  '--disable',
  '--remote',
  '--remote-auth-token-env',
  '--strict-config',
  '--image',
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  '--cd',
  '--no-alt-screen',
  '--help',
  '--version',
  // #638. "Run the session in a new managed Git worktree": Codex moves the session into a checkout of its own,
  // which changes the directory the session is grouped and resumed under. Not measured here; offering it, as
  // Claude and Hermes offer theirs, is a feature of its own with a real launch behind it.
  '--worktree',
  // #638. "Run without the shared background server, even if it is already running": it changes how Codex
  // runs a session (the app-server daemon, #759), not what the session does, and nobody has measured a session
  // under it here.
  '--no-daemon',
  // "Open the session on Codex Cloud" (0.179.0). The session runs in the cloud, so this app expects no local rollout
  // for the scan to find, adopt or resume: the same call as Claude's `--cloud` (#537). Read from the help, not
  // measured with an account.
  '--cloud',
  // "Use this saved Cloud environment when starting a thread with --cloud": it only means something beside --cloud,
  // which is not offered. It does not set environment variables, whatever the name suggests.
  '--env',
]);

// A select field whose CLI writes its accepted values in PROSE rather than declaring them, so there is
// nothing machine-readable to compare our choices against. Each entry says which field and why — a stale
// one (the field is gone, or the CLI has started declaring its values) is reported, so this cannot quietly
// become a place to silence a finding.
const CHOICES_NOT_ENUMERATED = new Set([
  // #617. `--local-provider`'s help is a sentence — "Specify which local provider to use (lmstudio or
  // ollama). If not specified with --oss, will use config default or show selection" — and clap prints no
  // `[possible values: …]` for it, because the option takes a free-form provider name. Parsing the two out
  // of that sentence would be a guess about prose, and a guess here either invents a dead value or hides a
  // real one.
  'localProvider',
  // #878. Codex has no flag for the reasoning effort; it is the config key `model_reasoning_effort`, sent as
  // `-c model_reasoning_effort=<level>`, so `--help` lists no values for it. The levels a model takes come
  // from `codex debug models` instead (`src/backends/codex/models.js`), and the form narrows to those.
  'effort',
]);

/** The option DEFINITIONS in Codex' `Options:` block, each with the description lines that belong to it. */
function extractOptions(help) {
  const lines = [];
  let inOptions = false;
  for (const line of String(help || '').split(/\r?\n/)) {
    if (/^Options:\s*$/i.test(line)) { inOptions = true; continue; }
    if (!inOptions) continue;
    lines.push(line);
  }
  return optionBlocks(lines);
}

function extractCommands(help) {
  const found = new Set();
  let inCommands = false;
  for (const line of String(help || '').split(/\r?\n/)) {
    if (/^Commands:\s*$/i.test(line)) { inCommands = true; continue; }
    if (inCommands && /^Arguments:\s*$/i.test(line)) break;
    if (!inCommands) continue;
    const m = /^\s{2}([a-z][a-z0-9-]*)\s/.exec(line);
    if (m) found.add(m[1]);
  }
  return found;
}

// #925. Codex 0.175.0 limited `-c` to a table of legacy keys and refuses to start on any other. The keys this app
// sends are DERIVED, like the flags: every `-c` argument `buildLaunch` emits for a declared field (each choice of a
// select), and every one the MCP injection emits for a stdio row and an http row with all their parts. The user's
// own `configOverrides` are not this app's keys and are left out; the settings form judges those
// (`src/backends/codex/config-keys.js`).
function sentConfigEntries() {
  const entries = new Map(); // key -> one full `key=value` entry
  const take = (args) => {
    for (let i = 0; i < (args || []).length - 1; i++) {
      if (args[i] !== '-c') continue;
      const entry = String(args[i + 1]);
      const key = entry.slice(0, entry.indexOf('='));
      if (key && !entries.has(key)) entries.set(key, entry);
    }
  };
  for (const v of launchVariants(codex, { undeclaredOptions: false })) {
    if (v.options && Object.prototype.hasOwnProperty.call(v.options, 'configOverrides')) continue;
    take(codex.buildLaunch(v).args);
  }
  const injected = codex.buildMcpInjection({
    cwd: '/project',
    servers: [
      { name: 'probe_stdio', transport: 'stdio', command: 'node', args: ['server.js'], cwd: '/project', env: { PROBE_KEY: 'x' } },
      { name: 'probe_http', transport: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer x', 'X-Probe': 'y' } },
    ],
  });
  take(injected && injected.args);
  return entries;
}

// The first Codex that checks `-c` keys. Below it there is nothing to probe, and the probe is not run at all:
// measured on 0.174.0, `codex exec` with an empty home creates a session and tries to reach the model before it
// fails for want of a login, so the probe would be one step from a real turn.
const CONFIG_CHECK_SINCE = [0, 175, 0];

function versionOf(launch) {
  const r = spawnSync(launch.command, [...launch.args, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(`${r.stdout || ''}`);
  return m ? m.slice(1, 4).map(Number) : null;
}

const atLeast = (v, min) => v[0] !== min[0] ? v[0] > min[0] : v[1] !== min[1] ? v[1] > min[1] : v[2] >= min[2];

// Each key on its own, so a refusal names the key. From 0.175.0 the key is checked before the login, so with an
// empty home and both API key variables removed an accepted key ends at "Not logged in" (measured on 0.179.0, no
// session written, no request) and a refused one at "unknown configuration field". Only those two answers count;
// anything else (a timeout, a spawn error, other output) is reported as unanswered, never as accepted.
function auditConfigKeys(launch) {
  const entries = sentConfigEntries();
  const version = versionOf(launch);
  if (!version) return { skipped: 'the installed Codex did not say its version', checked: [], refused: [], unanswered: [] };
  if (!atLeast(version, CONFIG_CHECK_SINCE)) {
    return { skipped: `Codex ${version.join('.')} does not check -c keys (that began with ${CONFIG_CHECK_SINCE.join('.')})`, checked: [], refused: [], unanswered: [] };
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-config-'));
  const env = { ...process.env, CODEX_HOME: home };
  delete env.CODEX_API_KEY;
  delete env.OPENAI_API_KEY;
  // A server's keys go together, as the launch sends them: one of them alone is an incomplete server ("invalid
  // transport", measured), which says nothing about whether the key is taken. Every other key goes alone.
  const groups = new Map();
  for (const [key, entry] of entries) {
    const server = /^mcp_servers\.[^.]+/.exec(key);
    const id = server ? server[0] : key;
    if (!groups.has(id)) groups.set(id, { keys: [], args: [] });
    groups.get(id).keys.push(key);
    groups.get(id).args.push('-c', entry);
  }
  const refused = [];
  const unanswered = [];
  try {
    for (const [id, group] of groups) {
      const r = spawnSync(launch.command, [...launch.args, 'exec', '--skip-git-repo-check', ...group.args, 'probe'],
        { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 1024 * 1024 });
      const out = `${r.stderr || ''}\n${r.stdout || ''}`;
      const m = /unknown configuration field[^\n]*/i.exec(out);
      if (m) refused.push({ key: id, line: m[0].trim() });
      else if (r.error || !/not logged in/i.test(out)) unanswered.push({ key: id, why: r.error ? (r.error.code || 'spawn failed') : `exit ${r.status}, no login refusal` });
    }
  } finally {
    // An orphaned child can still hold a file in the home on Windows; a leftover temp folder must not hide the result.
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* left for the OS to clear */ }
  }
  return { skipped: null, checked: [...entries.keys()], refused, unanswered };
}

function codexCommand(exe) {
  if (process.platform === 'win32' && /\.cmd$/i.test(exe)) {
    return { command: 'node', args: [path.join(path.dirname(exe), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')] };
  }
  return { command: exe, args: [] };
}

function main() {
  const exe = findOnPath('codex');
  if (!exe) { console.error('Codex executable not found on PATH.'); process.exit(2); }
  const launch = codexCommand(exe);
  let help;
  try { help = plainHelp(execFileSync(launch.command, [...launch.args, '--help'], { encoding: 'utf8', maxBuffer: 1024 * 1024 })); }
  catch (err) { console.error('Could not run codex --help:', err?.message || err); process.exit(2); }

  const commands = extractCommands(help);
  const missingCommands = [...REQUIRED_COMMANDS].filter(c => !commands.has(c));
  if (missingCommands.length) {
    console.error('Codex no longer advertises required commands:');
    for (const c of missingCommands) console.error('  ' + c);
    process.exit(1);
  }

  const blocks = extractOptions(help);
  const groups = blocks.map(b => b.flags);
  const { advertised, unknown, missing } = auditFlags({ backend: codex, groups, excluded: AUDITED_EXCLUDED });

  // The VALUES audit runs BEFORE the unaudited-flag report, and the order is deliberate: a dead value
  // kills a session at spawn, while an unaudited flag is a decision somebody still owes. This script
  // reports `--worktree` as unaudited today (its own decision, #617 left it alone), so a values check
  // placed after that report would never run at all.
  const choices = auditChoices({ backend: codex, blocks, excluded: CHOICES_NOT_ENUMERATED });

  if (choices.dead.length) {
    console.error('Codex no longer accepts values this app offers:');
    for (const d of choices.dead) console.error(`  ${d.field} = "${d.choice}" (${d.flag} takes: ${d.values.join(', ')})`);
    console.error('Drop the choice in src/backends/codex/index.js and declare what a stored one becomes (retiredChoices).');
    process.exit(1);
  }

  if (choices.unenumerated.length) {
    console.error('Codex declares no possible values for options this app offers a fixed list for:');
    for (const u of choices.unenumerated) console.error(`  ${u.field}: ${u.why}`);
    console.error('Add it to CHOICES_NOT_ENUMERATED in this file with the reason — the audit must not claim coverage it lacks.');
    process.exit(1);
  }

  if (choices.stale.length) {
    console.error('A declaration about this CLI’s values is out of date:');
    for (const s of choices.stale) console.error(`  ${s.field}: ${s.why}`);
    process.exit(1);
  }

  // Before the unaudited-flag report for the same reason as the values: a refused key kills every session at spawn.
  const config = auditConfigKeys(launch);
  if (config.refused.length) {
    console.error('Codex refuses -c keys this app sends:');
    for (const r of config.refused) console.error(`  ${r.key}: ${r.line}`);
    console.error('Send the setting through a dedicated flag or a per-spawn config instead (src/backends/codex/index.js, mcp-inject.js), and regenerate the key table with scripts/codex-legacy-fields.js.');
    process.exit(1);
  }
  if (config.unanswered.length) {
    console.error('Codex gave no clear answer about -c keys this app sends (neither accepted nor refused):');
    for (const u of config.unanswered) console.error(`  ${u.key}: ${u.why}`);
    console.error('Run the probe by hand with an empty CODEX_HOME; the expected answer for an accepted key is "Not logged in".');
    process.exit(1);
  }
  if (config.skipped) console.log(`-c key probe skipped: ${config.skipped}.`);

  if (unknown.length) {
    console.error('Codex exposes unaudited top-level options:');
    for (const opt of unknown) console.error('  ' + opt);
    console.error('Offer it in src/backends/codex/index.js, or add it to this audit list with the reason.');
    process.exit(1);
  }

  if (missing.length) {
    console.error('Codex no longer takes options this app sends:');
    for (const opt of missing) console.error('  ' + opt);
    console.error('Fix src/backends/codex/index.js (buildLaunch / configFields), docs and tests for the installed Codex CLI.');
    process.exit(1);
  }

  console.log(`Codex help audit passed (${path.basename(exe)}; ${commands.size} commands, ${advertised.length} top-level options, ${choices.checked.length} enum field(s), ${config.checked.length} -c key(s) checked).`);
}

if (require.main === module) main();

module.exports = { sentConfigEntries, auditConfigKeys };
