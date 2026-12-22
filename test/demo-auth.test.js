// `npm run demo:auth` logs a CLI in inside the demo home. It used to copy the user's own credential file there,
// and two homes with one refresh token take it away from each other, so a demo turn could log the real CLI out.
//
// Nothing here starts a CLI or touches a real home: the executable, the status call and the login call are stand-ins.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BACKENDS, report, login, commandFor } = require('../scripts/demo-auth');
const { demoEnv, resolveDemoDir } = require('../scripts/seed-demo');
const { stripComments } = require('./helpers/strip-comments');

const HOME_VARS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HERMES_HOME', 'PI_CODING_AGENT_DIR'];

const CREDENTIALS = ['.credentials.json', 'auth.json'];

/** A demo directory, with the user's own CLI homes pointed at a folder whose logins must stay there, unchanged and uncopied. */
async function withDemo(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-demo-auth-'));
  const demoDir = path.join(root, 'demo');
  const realHome = path.join(root, 'real');
  fs.mkdirSync(demoDir);
  fs.mkdirSync(realHome);
  const names = [...HOME_VARS, 'CLAUDE_CODE_OAUTH_TOKEN', ...Object.keys(demoEnv(demoDir))];
  const before = names.map((n) => [n, process.env[n]]);
  for (const n of HOME_VARS) process.env[n] = realHome;
  for (const f of CREDENTIALS) fs.writeFileSync(path.join(realHome, f), 'REAL-LOGIN');
  try {
    await run({ demoDir, realHome });
    assert.deepEqual(fs.readdirSync(realHome).sort(), [...CREDENTIALS].sort(), 'nothing is written towards a real home');
    for (const f of CREDENTIALS) assert.equal(fs.readFileSync(path.join(realHome, f), 'utf8'), 'REAL-LOGIN');
    for (const f of fs.readdirSync(demoDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
      assert.doesNotMatch(fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'), /REAL-LOGIN/, `${f.name} is a copy of a real login`);
    }
  } finally {
    for (const [n, v] of before) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Every home variable of the child points into the demo: a CLI that looks into another one's home finds the demo's. */
function assertDemoHomes(env, demoDir) {
  for (const n of HOME_VARS) assert.ok(path.resolve(env[n]).startsWith(path.resolve(demoDir) + path.sep), `${n} is ${env[n]}`);
}

const find = (id) => path.join(path.sep, 'bin', id);
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

test('the script copies no file, and names no real home', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'demo-auth.js'), 'utf8'));
  assert.doesNotMatch(src, /copyFile|cpSync|homedir|LOCALAPPDATA/,
    'a copied login and its original log each other out: let the CLI log in in the demo home instead');
});

test('every login runs in the demo home, whatever home the user has set', () => withDemo(({ demoDir }) => {
  for (const b of BACKENDS.filter((x) => x.login)) {
    const calls = [];
    const code = login(demoDir, b.id, b.needsProvider ? 'anthropic' : undefined,
      { find, run: (file, args, opts) => { calls.push({ file, args, opts }); return { status: 0 }; }, say() {} });
    assert.equal(code, 0, b.id);
    const last = calls.pop();
    assert.deepEqual(last.args, b.needsProvider ? [...b.login, 'anthropic'] : b.login);
    assert.equal(last.opts.stdio, 'inherit', 'the login is a conversation with the user');
    assert.deepEqual(calls.map((c) => c.args), b.before ? [b.before] : []);
    for (const c of [...calls, last]) assertDemoHomes(c.opts.env, demoDir);
  }
}));

test('Hermes is told not to borrow the other CLIs\' logins, or no login starts', () => withDemo(({ demoDir }) => {
  const calls = [];
  const run = (file, args) => { calls.push(args); return { status: 1 }; };
  assert.equal(login(demoDir, 'hermes', undefined, { find, run, say() {} }), 1);
  assert.deepEqual(calls, [['config', 'set', 'auth.adopt_external_logins', 'false']]);
}));

test('a demo home that is a link to somewhere else is refused', () => withDemo(async ({ demoDir, realHome }) => {
  fs.mkdirSync(path.join(demoDir, 'stores'));
  fs.symlinkSync(realHome, path.join(demoDir, 'stores', 'codex'), 'junction');
  const run = () => { throw new Error('must not run'); };
  assert.throws(() => login(demoDir, 'codex', undefined, { find, run, say() {} }), /CODEX_HOME does not point into the demo/);
  await assert.rejects(report(demoDir, { find, ask: run }), /CODEX_HOME/);
  fs.unlinkSync(path.join(demoDir, 'stores', 'codex'));
}));

test('a relative demo directory is made absolute', () => {
  const before = process.env.SWITCHBOARD_DEMO_DIR;
  process.env.SWITCHBOARD_DEMO_DIR = 'some-demo';
  try { assert.equal(path.resolve(resolveDemoDir()), path.join(process.cwd(), 'some-demo')); assert.ok(path.isAbsolute(resolveDemoDir())); } finally {
    if (before === undefined) delete process.env.SWITCHBOARD_DEMO_DIR; else process.env.SWITCHBOARD_DEMO_DIR = before;
  }
});

test('a login that failed is reported and primes nothing', () => withDemo(({ demoDir }) => {
  const said = [];
  assert.equal(login(demoDir, 'claude', undefined, { find, run: () => ({ status: 1 }), say: (m) => said.push(m) }), 1);
  assert.match(said.join('\n'), /did not finish/);
  assert.equal(fs.existsSync(path.join(demoDir, 'stores', 'claude', '.claude.json')), false);
}));

test('a Claude login marks onboarding done and keeps what the demo config held', () => withDemo(({ demoDir }) => {
  const file = path.join(demoDir, 'stores', 'claude', '.claude.json');
  write(file, { projects: { x: 1 } });
  assert.equal(login(demoDir, 'claude', undefined, { find, run: () => ({ status: 0 }), say() {} }), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { projects: { x: 1 }, hasCompletedOnboarding: true, theme: 'dark' });
  for (const text of ['{ broken', 'null', '[]']) {
    fs.writeFileSync(file, text);
    assert.equal(login(demoDir, 'claude', undefined, { find, run: () => ({ status: 0 }), say() {} }), 0);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'a file that is no config is left alone');
  }
}));

test('a wrong call starts nothing', () => withDemo(({ demoDir }) => {
  const run = () => { throw new Error('must not run'); };
  for (const [id, provider] of [['nope'], ['agy'], ['pi'], ['pi', 'a & b'], ['claude', 'extra']]) {
    assert.equal(login(demoDir, id, provider, { find, run, say() {} }), 2, `${id} ${provider}`);
  }
}));

test('the report asks each CLI in the demo home and never shows an account', () => withDemo(async ({ demoDir }) => {
  // #427: Hermes writes an auth.json of its own on first start, with nobody chosen in it.
  write(path.join(demoDir, 'stores', 'hermes', 'auth.json'), { version: 1, providers: {}, credential_pool: [] });
  write(path.join(demoDir, 'stores', 'pi-agent', 'auth.json'), { anthropic: { refresh: 'SECRET' } });
  const answers = { claude: 'in', codex: 'out' };
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'x';
  const ask = async (exe, args, env, cwd) => {
    assert.equal(cwd, demoDir);
    assertDemoHomes(env, demoDir);
    if (path.basename(exe) === 'claude') assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'a token in the shell is not a demo login');
    return answers[path.basename(exe)];
  };
  const rows = await report(demoDir, { find, ask });
  assert.deepEqual(rows.map((r) => [r.id, r.state]),
    [['claude', 'in'], ['codex', 'out'], ['hermes', 'out'], ['pi', 'in'], ['agy', 'skip']]);
  assert.match(rows[1].detail, /npm run demo:auth -- codex/);
  assert.match(rows[3].detail, /anthropic/);
  assert.doesNotMatch(JSON.stringify(rows), /SECRET/);

  write(path.join(demoDir, 'stores', 'hermes', 'auth.json'), { active_provider: 'nous' });
  assert.equal((await report(demoDir, { find, ask })).find((r) => r.id === 'hermes').state, 'in');
  assert.ok((await report(demoDir, { find: () => null, ask })).every((r) => r.state === 'skip'));
}));

test('an npm shim goes through cmd.exe, quoted', { skip: process.platform !== 'win32' }, () => {
  const cmd = commandFor('C:\\a b\\codex.cmd', ['login', 'status']);
  assert.equal(cmd.args[3], '""C:\\a b\\codex.cmd" login status"');
  assert.equal(cmd.options.windowsVerbatimArguments, true);
  assert.equal(commandFor('C:\\a\\claude.exe', ['x']).file, 'C:\\a\\claude.exe');
});
