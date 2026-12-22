// scripts/measure-login.js — the login of the measurement scripts that run real turns in a CLI home of their own.
//
// Those scripts used to copy the account's `auth.json` into that home. A login is a refresh token the CLI exchanges for a
// new one, so copy and original log each other out (the reason `demo-auth.js` copies nothing either). The measurement
// home therefore gets a login of its own, made once by the CLI itself, and is kept for the next run.
//
//   node scripts/measure-login.js codex --home=<dir>                  # for the measure-codex-* scripts
//   node scripts/measure-login.js pi --dir=<dir> [--provider=<id>]    # for measure-pi-mcp-hot-add.js (default anthropic)
//
// One <dir> per CLI serves all of its scripts. Do not copy its `auth.json` to a second one: that is the same mistake.
// A <dir> from before this script holds such a copy, so a home counts as logged in only once this script did it.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { samePath, isAtOrInside } = require('../src/app/path-containment');

// Left in the home by a login made here.
const MARKER = '.measure-login';

const CLIS = {
  codex: {
    option: 'home', folder: 'home', variable: 'CODEX_HOME',
    real: () => [process.env.CODEX_HOME, path.join(os.homedir(), '.codex')],
    login: () => ['login'],
    // What a run writes for itself and the next one, perhaps of another script, must not meet.
    leftovers: ['config.toml', path.join('rules', 'default.rules')],
  },
  pi: {
    option: 'dir', folder: 'agent', variable: 'PI_CODING_AGENT_DIR',
    real: () => [process.env.PI_CODING_AGENT_DIR, path.join(os.homedir(), '.pi', 'agent')],
    login: (provider) => ['auth', 'login', provider],
    leftovers: ['mcp.json'],
  },
};

const expandTilde = (p) => p.replace(/^~(?=$|[\\/])/, () => os.homedir());

/** The CLI home under a measurement directory, absolute. Refuses the user's own home, which a run would write into. */
function homeUnder(id, dir) {
  const cli = CLIS[id];
  // A share can name the user's own disk under a spelling no comparison sees through.
  if (/^[\\/]{2}/.test(path.resolve(dir))) throw new Error(`--${cli.option} must be a local directory.`);
  const home = path.join(path.resolve(dir), cli.folder);
  if (cli.real().some((real) => real && samePath(home, expandTilde(real)))) {
    throw new Error(`--${cli.option} leads to your own ${id} home. Name a directory of its own.`);
  }
  return home;
}

/**
 * The home a run may use: logged in, and without the configuration an earlier run left. Threads and the login stay.
 * Throws a sentence for the user when nobody has logged in there yet.
 */
function measureHome(id, dir, provider) {
  const cli = CLIS[id];
  const home = homeUnder(id, dir);
  const auth = path.join(home, 'auth.json');
  let ready = fs.existsSync(auth) && fs.existsSync(path.join(home, MARKER));
  if (ready && provider) {
    // Pi logs in per provider: the names in its file, never the values.
    try { ready = Object.hasOwn(JSON.parse(fs.readFileSync(auth, 'utf8')), provider); } catch { ready = false; }
  }
  if (!ready) {
    throw new Error(`No login of its own there yet. Run once: node scripts/measure-login.js ${id} --${cli.option}=<dir>${provider ? ` --provider=${provider}` : ''}`);
  }
  for (const name of cli.leftovers) {
    const file = path.join(home, name);
    if (!isAtOrInside(path.dirname(file), home)) throw new Error(`${name} in that home leads somewhere else. Remove the link.`);
    fs.rmSync(file, { force: true });
  }
  return home;
}

/** `measureHome` for a script's top level: prints the sentence and ends the run. */
function measureHomeOrExit(id, dir, provider) {
  try { return measureHome(id, dir, provider); } catch (err) {
    console.error(err.message);
    return process.exit(1);
  }
}

/** Run the CLI's own login in the measurement home, in this terminal. Answers an exit code. */
function login(id, dir, provider, { find, run = spawnSync, say = console.log } = {}) {
  const { commandFor } = require('./demo-auth');
  const exe = (find || require('../src/backends/file-store').findOnPath)(id);
  if (!exe) { say(`${id} was not found on PATH.`); return 2; }
  const home = homeUnder(id, dir);
  // Pi keeps one entry per provider, so a login over an old copy would leave the copy's other entries in use.
  if (fs.existsSync(path.join(home, 'auth.json')) && !fs.existsSync(path.join(home, MARKER))) {
    say(`${id}: that directory holds a login this script did not make, probably a copy. Use a new directory, or delete its auth.json first (no logout: it can end the original's login too).`);
    return 2;
  }
  fs.mkdirSync(home, { recursive: true });
  const cmd = commandFor(exe, CLIS[id].login(provider));
  const res = run(cmd.file, cmd.args, { ...cmd.options, cwd: home, env: { ...process.env, [CLIS[id].variable]: home }, stdio: 'inherit' });
  if (res.error || res.status !== 0) { say(`\n${id}: the login did not finish.`); return 1; }
  fs.writeFileSync(path.join(home, MARKER), 'Logged in by scripts/measure-login.js. Not a copy of another login.\n');
  return 0;
}

function main(args) {
  const id = args[0];
  const opt = (name) => { const hit = args.find((a) => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : null; };
  const cli = Object.hasOwn(CLIS, id || '') ? CLIS[id] : null;
  const dir = cli && opt(cli.option);
  const provider = opt('provider') || 'anthropic';
  if (!dir || !/^[a-z0-9][\w.-]*$/i.test(provider)) {
    console.error('Usage: node scripts/measure-login.js codex --home=<dir> | pi --dir=<dir> [--provider=<id>]');
    return 2;
  }
  try { return login(id, dir, provider); } catch (err) { console.error(err.message); return 1; }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { measureHome, measureHomeOrExit, homeUnder, login, MARKER };
