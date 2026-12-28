// The measurement scripts run real turns in a CLI home of their own, with a login of its own. They used to copy the
// account's auth.json there, and a copied login and its original log each other out.
//
// Nothing here starts a CLI or touches a real home.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { spawnSync } = require('node:child_process');
const { measureHome, homeUnder, login, MARKER } = require('../scripts/measure-login');
const { stripComments } = require('./helpers/strip-comments');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const read = (name) => stripComments(fs.readFileSync(path.join(SCRIPTS, name), 'utf8'));
const NAMES_A_LOGIN = (src) => /auth\.json|\.credentials\.json/.test(src);
// The scripts that may name a credential file, and why that is no copy. Every other one is refused, however it would copy.
const MAY_NAME = {
  'demo-auth.js': 'reads provider names out of the demo\'s own file',
  'measure-login.js': 'checks that the measurement home has a login, and its provider names',
  'measure-codex-profiles.js': 'the --deny-read profile forbids Codex to read it',
};

function withDir(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-measure-login-'));
  try { return run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('no script copies a CLI login', () => {
  assert.ok(NAMES_A_LOGIN("fs.writeFileSync(dst, fs.readFileSync(path.join(real, 'auth.json')))"), 'the pattern finds the shape it is for');
  const found = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.js') && NAMES_A_LOGIN(read(f)));
  for (const f of found) assert.doesNotMatch(read(f), /copyFile|cpSync/, f);
  assert.deepEqual(found.sort(), Object.keys(MAY_NAME).sort(), 'use measureHomeOrExit from scripts/measure-login.js: the home gets a login of its own');
});

test('every script that needs a logged-in home asks measure-login for it', () => {
  const users = fs.readdirSync(SCRIPTS).filter((f) => /^measure-.*\.js$/.test(f) && /measureHomeOrExit\(/.test(read(f)) && f !== 'measure-login.js');
  assert.deepEqual(users.sort(), ['measure-codex-app-server.js', 'measure-codex-cache-bound.js', 'measure-codex-mcp-hot-add.js',
    'measure-codex-mcp-inject.js', 'measure-codex-message-in.js', 'measure-codex-profiles.js', 'measure-codex-queue.js',
    'measure-pi-mcp-hot-add.js']);
  // The login is the user's from then on: a script that removed it would ask for a new one on every run.
  for (const f of users) assert.doesNotMatch(read(f), /(unlink|rm)Sync\([^)]*auth/i, f);
});

test('a home without a login is refused with the command that makes one', () => withDir((dir) => {
  assert.throws(() => measureHome('codex', dir), /measure-login\.js codex --home=<dir>/);
  assert.throws(() => measureHome('pi', dir, 'openai'), /measure-login\.js pi --dir=<dir> --provider=openai/);
  // A copy an earlier version of the scripts made: a login, but not one of its own.
  fs.mkdirSync(path.join(dir, 'home'));
  fs.writeFileSync(path.join(dir, 'home', 'auth.json'), '{}');
  assert.throws(() => measureHome('codex', dir), /No login of its own/);
  fs.mkdirSync(path.join(dir, 'agent'));
  fs.writeFileSync(path.join(dir, 'agent', MARKER), '');
  fs.writeFileSync(path.join(dir, 'agent', 'auth.json'), '{"anthropic":{}}');
  assert.throws(() => measureHome('pi', dir, 'openai'), /No login of its own/);
  assert.equal(measureHome('pi', dir, 'anthropic'), path.join(dir, 'agent'));
}));

test('a run keeps the login and the threads, and drops the configuration of the run before', () => withDir((dir) => {
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(home, 'sessions'));
  for (const f of ['auth.json', MARKER, 'config.toml', path.join('rules', 'default.rules')]) fs.writeFileSync(path.join(home, f), 'x');
  assert.equal(measureHome('codex', dir), home);
  assert.deepEqual(fs.readdirSync(home).sort(), [MARKER, 'auth.json', 'rules', 'sessions']);
  assert.deepEqual(fs.readdirSync(path.join(home, 'rules')), []);

  // A linked folder inside the home is not the home's: nothing is deleted through it.
  const elsewhere = path.join(dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'default.rules'), 'mine');
  fs.rmdirSync(path.join(home, 'rules'));
  fs.symlinkSync(elsewhere, path.join(home, 'rules'), 'junction');
  assert.throws(() => measureHome('codex', dir), /leads somewhere else/);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'default.rules'), 'utf8'), 'mine');
  fs.unlinkSync(path.join(home, 'rules'));
}));

test('a share is refused', { skip: process.platform !== 'win32' }, () => {
  assert.throws(() => homeUnder('codex', '\\\\localhost\\C$\\x'), /local directory/);
});

test('every script starts and asks for the login, also in a directory that exists', () => withDir((dir) => {
  const runs = [['app-server', ['init']], ['cache-bound', []], ['mcp-hot-add', []], ['mcp-inject', []], ['profiles', []]]
    .map(([name, args]) => [`measure-codex-${name}.js`, [...args, `--home=${dir}`]]);
  for (const [name, args] of [...runs, ['measure-pi-mcp-hot-add.js', [`--dir=${dir}`]]]) {
    const res = spawnSync(process.execPath, [path.join(SCRIPTS, name), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    assert.equal(res.status, 1, name);
    assert.match(res.stderr, /No login of its own there yet/, name);
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing is made before the login is there');
}));

test('the user\'s own home is refused, also through a link, and keeps its configuration', () => withDir((dir) => {
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  for (const f of ['auth.json', 'config.toml']) fs.writeFileSync(path.join(real, f), 'mine');
  const probe = path.join(dir, 'probe');
  fs.mkdirSync(probe);
  fs.symlinkSync(real, path.join(probe, 'home'), 'junction');
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = real;
  try {
    assert.throws(() => measureHome('codex', probe), /your own codex home/);
    assert.throws(() => login('codex', probe, undefined, { find: () => 'x', run: () => { throw new Error('must not run'); }, say() {} }), /your own codex home/);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
    fs.unlinkSync(path.join(probe, 'home'));
  }
  assert.equal(fs.readFileSync(path.join(real, 'config.toml'), 'utf8'), 'mine');
}));

test('no login is made over a copy an earlier version left', () => withDir((dir) => {
  fs.mkdirSync(path.join(dir, 'agent'));
  fs.writeFileSync(path.join(dir, 'agent', 'auth.json'), '{"openai":{}}');
  const said = [];
  assert.equal(login('pi', dir, 'anthropic', { find: () => 'x', run: () => { throw new Error('must not run'); }, say: (m) => said.push(m) }), 2);
  assert.match(said.join(), /probably a copy/);
}));

test('the login runs in the measurement home', () => withDir((dir) => {
  const calls = [];
  const deps = { find: (id) => path.join(path.sep, 'bin', id), run: (file, args, opts) => { calls.push({ args, opts }); return { status: 0 }; }, say() {} };
  assert.equal(login('codex', dir, undefined, deps), 0);
  assert.equal(login('pi', dir, 'anthropic', deps), 0);
  assert.deepEqual(calls.map((c) => c.args), [['login'], ['auth', 'login', 'anthropic']]);
  assert.equal(calls[0].opts.env.CODEX_HOME, homeUnder('codex', dir));
  assert.equal(calls[1].opts.env.PI_CODING_AGENT_DIR, homeUnder('pi', dir));
  assert.ok(fs.existsSync(path.join(homeUnder('codex', dir), MARKER)));
  const other = path.join(dir, 'other');
  assert.equal(login('codex', other, undefined, { ...deps, run: () => ({ status: 1 }) }), 1);
  assert.equal(fs.existsSync(path.join(homeUnder('codex', other), MARKER)), false);
}));
