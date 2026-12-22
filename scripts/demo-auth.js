// scripts/demo-auth.js — log a CLI in INSIDE the demo home, and say which ones are (#241).
//
// Why this exists. `npm run demo:start` points each CLI at an isolated home (CLAUDE_CONFIG_DIR,
// CODEX_HOME, …) so a session launched from the demo writes its transcript into the demo store instead
// of the user's real one. The credentials live in that same home — so an isolated CLI starts out logged
// OUT, and a live demo session dies at the login prompt.
//
// This script used to copy the user's own credential file into the demo. It does not any more: a login
// is a refresh token that the CLI exchanges for a new one, so two homes holding the same token take it
// away from each other, and a turn in the demo can log the user's real CLI out. The demo therefore gets
// a login of its own, made by the CLI itself, and nothing here reads or writes a real home.
//
//   npm run demo:auth                    # which CLIs are logged in in the demo, and how to log in
//   npm run demo:auth -- claude          # run that CLI's own login in the demo home
//   npm run demo:auth -- pi anthropic    # Pi logs in per provider
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const { resolveDemoDir, demoEnv } = require('./seed-demo');
const { isInside } = require('../src/app/path-containment');
const { writeTextFile } = require('../src/app/safe-write');

const STATUS_TIMEOUT_MS = 30000;

// How each CLI logs in and how it says whether it is. WHERE its home is does not stand here: that is the
// descriptor's `cliHomeEnv`, the same answer a session started in the demo gets.
//
// `status`: the CLI's own command, exit 0 = logged in, 1 = not (measured for both that have one).
// `read`: for a CLI without such a command, the answer out of the DEMO home's own file. Names only.
const BACKENDS = [
  // `envLogins`: a token in the shell makes `claude auth status` answer "logged in" for an empty home (measured).
  { id: 'claude', login: ['auth', 'login'], status: ['auth', 'status'], prime: primeClaudeConfig,
    envLogins: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] },
  { id: 'codex', login: ['login'], status: ['login', 'status'] },
  // `hermes login` is deprecated; `hermes model` is where a provider is signed in to and chosen.
  // Hermes borrows and refreshes the logins of Claude Code and Codex when it has none of its own, which is the
  // sharing this script exists to avoid; its own setting turns that off, for the demo's sessions too.
  { id: 'hermes', login: ['model'], before: ['config', 'set', 'auth.adopt_external_logins', 'false'], homeVar: 'HERMES_HOME', read: readHermesLogin },
  // `pi auth check` answers for one named provider only, so the stored names are read instead.
  { id: 'pi', login: ['auth', 'login'], needsProvider: true, homeVar: 'PI_CODING_AGENT_DIR', read: readPiLogin },
  { id: 'agy', nothing: 'no store env var, so the demo cannot isolate it: it uses your real login' },
];

/**
 * Hermes writes an `auth.json` of its own on first start, with the right shape and no `active_provider`
 * (#427), so the file being there says nothing; that field does.
 */
function readHermesLogin(home) {
  const auth = readJson(path.join(home, 'auth.json'));
  return auth && typeof auth.active_provider === 'string' && auth.active_provider ? [auth.active_provider] : [];
}

function readPiLogin(home) {
  const auth = readJson(path.join(home, 'auth.json'));
  return auth && typeof auth === 'object' && !Array.isArray(auth) ? Object.keys(auth) : [];
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// A config dir the CLI has never seen puts Claude in the FIRST-RUN WIZARD (theme, tips), so a session sits
// on a prompt that is not Claude's prompt and never writes a transcript (measured on the first live demo
// launch). Merges into the demo's OWN .claude.json; the user's is never read, it carries their whole
// project history.
function primeClaudeConfig(home) {
  const file = path.join(home, '.claude.json');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  let config = {};
  if (text.trim()) {
    try { config = JSON.parse(text); } catch { config = null; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return 'the demo .claude.json is not a JSON object and was left alone';
  }
  if (config.hasCompletedOnboarding === true) return null;   // already primed, or the CLI onboarded itself

  config.hasCompletedOnboarding = true;
  config.theme = config.theme || 'dark';
  fs.mkdirSync(home, { recursive: true });
  const res = writeTextFile(file, JSON.stringify(config, null, 2), { expectPrevious: text, mustExist: false });
  return res.ok ? 'onboarding marked done in the demo .claude.json' : 'the demo .claude.json could not be written; the first session starts in the wizard';
}

/**
 * { <backend id>: its CLI home variables } for the demo, asked of the descriptors.
 *
 * A child gets ALL of them (`childEnv`), not only its own: a CLI that looks into another one's home, as Hermes
 * does, then finds the demo's there too.
 */
function demoHomes(demoDir) {
  // `cliHomeEnv` reads the store overrides from process.env at call time.
  Object.assign(process.env, demoEnv(demoDir));
  const homes = {};
  for (const b of BACKENDS) {
    const env = require('../src/backends').get(b.id).cliHomeEnv();
    if (!env) continue;
    // The one thing this script must never do is log in somewhere else, also through a link.
    for (const [name, dir] of Object.entries(env)) {
      if (!path.isAbsolute(dir) || !isInside(dir, demoDir)) throw new Error(`${name} does not point into the demo directory`);
    }
    homes[b.id] = env;
  }
  return homes;
}

const childEnv = (homes) => Object.assign({}, process.env, ...Object.values(homes));

/** How to start a CLI found on PATH. An npm `.cmd` shim needs cmd.exe; every argument here is a plain word. */
function commandFor(exe, args) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return { file: exe, args, options: {} };
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `""${exe}" ${args.join(' ')}"`],
    options: { windowsVerbatimArguments: true },
  };
}

function findCli(id) {
  return require('../src/backends/file-store').findOnPath(id);
}

/** 'in' | 'out' | 'unknown' from the CLI's own status command. Its output names the account and is not shown. */
function askStatus(exe, args, env, cwd) {
  const { closeStdin } = require('../src/backends/cli-probe');
  const cmd = commandFor(exe, args);
  return new Promise((resolve) => {
    closeStdin(execFile(cmd.file, cmd.args, { ...cmd.options, cwd, env, timeout: STATUS_TIMEOUT_MS, windowsHide: true },
      (err) => resolve(!err ? 'in' : err.code === 1 ? 'out' : 'unknown')));
  });
}

const loginHint = (b) => `npm run demo:auth -- ${b.id}${b.needsProvider ? ' <provider>' : ''}`;

/** One row per backend: { id, state: 'in' | 'out' | 'unknown' | 'skip', detail }. */
async function report(demoDir, { find = findCli, ask = askStatus } = {}) {
  const homes = demoHomes(demoDir);
  return Promise.all(BACKENDS.map(async (b) => {
    if (b.nothing) return { id: b.id, state: 'skip', detail: b.nothing };
    const exe = find(b.id);
    if (!exe) return { id: b.id, state: 'skip', detail: 'not found on PATH' };
    if (b.read) {
      const names = b.read(homes[b.id][b.homeVar]);
      return names.length
        ? { id: b.id, state: 'in', detail: `logged in (${names.join(', ')})` }
        : { id: b.id, state: 'out', detail: `not logged in: ${loginHint(b)}` };
    }
    const env = childEnv(homes);
    for (const name of b.envLogins || []) delete env[name];
    const state = await ask(exe, b.status, env, demoDir);
    const detail = state === 'in' ? 'logged in' : `${state === 'out' ? 'not logged in' : 'its status command gave no answer'}: ${loginHint(b)}`;
    return { id: b.id, state, detail };
  }));
}

/** Run the CLI's own login in the demo home, in this terminal. Answers an exit code. */
function login(demoDir, id, provider, { find = findCli, run = spawnSync, say = console.log } = {}) {
  const b = BACKENDS.find((x) => x.id === id);
  if (!b) { say(`Unknown backend "${id}". One of: ${BACKENDS.filter((x) => x.login).map((x) => x.id).join(', ')}`); return 2; }
  if (b.nothing) { say(`${b.id}: ${b.nothing}`); return 2; }
  if (b.needsProvider ? !/^[a-z0-9][\w.-]*$/i.test(provider || '') : provider !== undefined) {
    say(`Usage: ${loginHint(b)}`);
    return 2;
  }
  const exe = find(b.id);
  if (!exe) { say(`${b.id} was not found on PATH.`); return 2; }

  const homes = demoHomes(demoDir);
  for (const dir of Object.values(homes).flatMap((env) => Object.values(env))) fs.mkdirSync(dir, { recursive: true });
  const env = childEnv(homes);
  const start = (args) => {
    const cmd = commandFor(exe, args);
    return run(cmd.file, cmd.args, { ...cmd.options, cwd: demoDir, env, stdio: 'inherit' });
  };
  if (b.before) {
    const prepared = start(b.before);
    if (prepared.error || prepared.status !== 0) { say(`\n${b.id}: ${b.before.join(' ')} failed, so no login was started.`); return 1; }
  }
  const res = start(provider === undefined ? b.login : [...b.login, provider]);
  if (res.error || res.status !== 0) { say(`\n${b.id}: the login did not finish.`); return 1; }
  const primed = b.prime ? b.prime(homes[b.id].CLAUDE_CONFIG_DIR) : null;
  if (primed) say(`${b.id}: ${primed}`);
  return 0;
}

async function main(args) {
  const demoDir = resolveDemoDir();
  if (args.some((a) => a.startsWith('-')) || args.length > 2) {
    console.log('Usage: npm run demo:auth [-- <backend> [<provider>]]\nIt no longer copies your logins, so there is no --force.');
    return 2;
  }
  fs.mkdirSync(demoDir, { recursive: true });
  console.log(`\nSwitchboard DEMO — CLI logins in ${demoDir}\n`);
  if (args.length) return login(demoDir, args[0], args[1]);

  const mark = { in: '  +', out: '  !', unknown: '  ?', skip: '  -' };
  for (const r of await report(demoDir)) console.log(`${mark[r.state]} ${r.id.padEnd(8)} ${r.detail}`);
  console.log('\n  A login copied in by an earlier version of this script still counts here: delete it and log in again\n  (docs/demo-env.md).\n');
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`demo-auth failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { BACKENDS, report, login, commandFor };
