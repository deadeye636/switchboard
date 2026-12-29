// Installing an MCP server from the Marketplace (#977 T3, spec 38): the command main builds, where it runs, and what
// uv and pipx say they hold. No package manager is started and nothing is installed here.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const HOME = require('node:os').tmpdir();   // a folder that is there
const {
  init, registerIpc, installedPackages, runPackage, entryUses, INSTALLED_KEY, parseUv, parsePipx, BAD_PACKAGE, NO_WINDOW, NO_HOME, IN_WSL,
} = require('../src/app/mcp-packages');

afterEach(() => init({}));

const found = (answers) => async () => new Map(Object.entries(answers));
const at = (name) => ({ state: 'found', resolved: `/bin/${name}` });

test('uv\'s list is read with its commands, whatever colour or line ends it has', () => {
  const text = '\u001b[1mdemo-mcp v1.2.0\u001b[0m\r\n- demo-mcp\r\n- demo-cli\r\nother_tool v0.0.1a4 (python 3.14)\n- other\nwarning: something else\n';
  assert.deepEqual(parseUv(text), [
    { name: 'demo-mcp', version: '1.2.0', commands: ['demo-mcp', 'demo-cli'] },
    { name: 'other_tool', version: '0.0.1a4', commands: ['other'] },
  ]);
  assert.deepEqual(parseUv('No tools installed\n'), []);
});

test('pipx\' list is read from its JSON; another shape is an error, not an empty list', () => {
  const venv = (main_package) => ({ metadata: { main_package } });
  assert.deepEqual(parsePipx(JSON.stringify({ venvs: { a: venv({ package: 'a', package_version: '1', apps: ['a', 7] }), b: venv({}), c: null } })),
    [{ name: 'a', version: '1', commands: ['a'] }]);
  assert.deepEqual(parsePipx(JSON.stringify({ venvs: { 'a-dev': venv({ package: 'a', package_version: '1' }) } }))[0], { handle: 'a-dev', name: 'a', version: '1', commands: [] }, 'an environment with a suffix is managed by its own name');
  assert.deepEqual(parsePipx('{"venvs":{}}'), []);
  for (const bad of ['', '[]', '{}', 'null']) assert.throws(() => parsePipx(bad), undefined, bad);
});

test('each manager is asked by its full path, in the home folder; missing, unsure and failed are told apart', async () => {
  const calls = [];
  const execFile = (answer) => (file, args, opts, cb) => { calls.push({ file, args, cwd: opts.cwd, timeout: opts.timeout }); cb(...answer(file)); return { stdin: { end() {} } }; };
  init({ home: '/home', resolveCommands: found({ uv: at('uv'), pipx: { state: 'missing' } }), execFile: execFile(() => [null, 'demo-mcp v1\n- demo-mcp\n']) });
  assert.deepEqual(await installedPackages(), { uv: { state: 'ok', tools: [{ id: 'demo-mcp', name: 'demo-mcp', version: '1', commands: ['demo-mcp'], projects: [], known: false, update: 'uv tool upgrade demo-mcp', remove: 'uv tool uninstall demo-mcp' }] }, pipx: { state: 'missing' } });
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].file, calls[0].args.slice(0, 2), calls[0].cwd], ['/bin/uv', ['tool', 'list'], '/home']);
  assert.ok(calls[0].timeout > 0);

  const lines = [];
  init({
    home: '/home', log: { debug: (m) => lines.push(m) },
    resolveCommands: found({ uv: { state: 'unknown', reason: 'timeout' }, pipx: at('pipx') }),
    execFile: execFile(() => [Object.assign(new Error('Command failed: /secret/place'), { code: 'EACCES' })]),
  });
  const failed = await installedPackages();
  assert.deepEqual(failed, { uv: { state: 'unknown' }, pipx: { state: 'unknown', onPath: true } });
  assert.ok(!JSON.stringify(failed).includes('secret'));
  assert.equal(lines.length, 1);
});

test('an install types main\'s own command into a tab, in the home folder and not in the project', () => {
  const tabs = [];
  init({ home: HOME, openTab: (t) => { tabs.push(t); return true; } });
  assert.deepEqual(runPackage({ action: 'install', runtime: 'uv', identifier: 'demo-mcp', projectPath: '/work/p', command: 'rm -rf /', cwd: '/work/p' }), { ok: true });
  assert.deepEqual(runPackage({ action: 'install', runtime: 'pipx', identifier: 'demo-mcp' }), { ok: true });
  assert.deepEqual(tabs, [
    { projectPath: '/work/p', name: 'Install demo-mcp', command: 'uv tool install demo-mcp', cwd: HOME },
    { projectPath: null, name: 'Install demo-mcp', command: 'pipx install demo-mcp', cwd: HOME },
  ]);
});

test('a name or a runtime that does not pass opens nothing', () => {
  let opened = 0;
  init({ openTab: () => { opened++; return true; } });
  const bad = [undefined, null, 'x', {}, { runtime: 'uv' }, { identifier: 'demo-mcp' }, { runtime: 'npm', identifier: 'demo-mcp' }, { runtime: 'uv', identifier: 'demo-mcp' }, { action: 'run', runtime: 'uv', identifier: 'demo-mcp' }, { action: 'constructor', runtime: 'uv', identifier: 'demo-mcp' }, { runtime: 'constructor', identifier: 'demo-mcp' },
    ...['a b', 'a;b', '-flag', '@x/y', 'a[extra]', '$(x)', 'a\nb', '', 7, ['a']].flatMap(identifier => ['install', 'update', 'remove'].map(action => ({ action, runtime: 'uv', identifier })))];
  for (const request of bad) assert.deepEqual(runPackage(request), { ok: false, reason: BAD_PACKAGE }, JSON.stringify(request));
  assert.equal(opened, 0);
});

test('a WSL terminal shell and a missing window are said, and nothing is opened', () => {
  let opened = 0;
  const asked = [];
  init({ openTab: () => { opened++; return true; }, terminalShellIsWsl: (p) => { asked.push(p); return true; } });
  assert.deepEqual(runPackage({ action: 'install', runtime: 'uv', identifier: 'demo-mcp', projectPath: '/work/p' }), { ok: false, reason: IN_WSL });
  assert.deepEqual([opened, asked], [0, ['/work/p']]);
  init({ openTab: () => false });
  assert.deepEqual(runPackage({ action: 'install', runtime: 'uv', identifier: 'demo-mcp' }), { ok: false, reason: NO_WINDOW });
});

test('without a project the shell is not judged here: the main window picks the project, and the start refuses WSL', () => {
  const tabs = [];
  init({ home: HOME, openTab: (t) => { tabs.push(t.projectPath); return true; }, terminalShellIsWsl: () => true });
  assert.deepEqual(runPackage({ action: 'install', runtime: 'uv', identifier: 'demo-mcp' }), { ok: true });
  assert.deepEqual(tabs, [null]);
});

test('a home folder that is not there is refused: the launch would fall back to the project', () => {
  let opened = 0;
  init({ home: require('node:path').join(HOME, 'no-such-folder-977'), openTab: () => { opened++; return true; } });
  assert.deepEqual(runPackage({ action: 'install', runtime: 'uv', identifier: 'demo-mcp', projectPath: '/work/p' }), { ok: false, reason: NO_HOME });
  assert.equal(opened, 0);
});

test('a batch shim is asked through cmd.exe, one cmd would misread is not asked', async () => {
  const calls = [];
  const execFile = (file, args, opts, cb) => { calls.push({ file, args, verbatim: opts.windowsVerbatimArguments }); cb(null, '{"venvs":{}}'); return { stdin: { end() {} } }; };
  const shim = (resolved) => init({ platform: 'win32', resolveCommands: found({ uv: { state: 'missing' }, pipx: { state: 'found', resolved } }), execFile });
  shim('X:\\my tools\\pipx.bat');
  assert.deepEqual((await installedPackages()).pipx, { state: 'ok', tools: [] });
  assert.match(calls[0].file, /cmd\.exe$/i);
  assert.deepEqual([calls[0].args, calls[0].verbatim], [['/d', '/s', '/c', '""X:\\my tools\\pipx.bat" list --json"'], true]);
  shim('X:\\%TOOLS%\\pipx.cmd');
  assert.deepEqual((await installedPackages()).pipx, { state: 'unknown', onPath: true });
  assert.equal(calls.length, 1);
});

test('pipx\' list counts although one environment is broken; uv\'s failure and a broken reply do not', async () => {
  const failing = (stdout) => (file, args, opts, cb) => { cb(Object.assign(new Error('exit'), { code: 1 }), stdout); return { stdin: { end() {} } }; };
  const both = found({ uv: at('uv'), pipx: at('pipx') });
  init({ resolveCommands: both, execFile: failing('{"venvs":{}}') });
  assert.deepEqual(await installedPackages(), { uv: { state: 'unknown', onPath: true }, pipx: { state: 'ok', tools: [] } });
  init({ resolveCommands: both, execFile: failing('Traceback') });
  assert.deepEqual((await installedPackages()).pipx, { state: 'unknown', onPath: true });
});

test('update and remove type their own command, and only an install is remembered', () => {
  const tabs = [];
  const rows = {};
  init({ home: HOME, openTab: (t) => { tabs.push([t.name, t.command]); return true; }, getSetting: (k) => rows[k], setSetting: (k, v) => { rows[k] = v; } });
  for (const [action, runtime] of [['update', 'uv'], ['remove', 'uv'], ['update', 'pipx'], ['remove', 'pipx']]) assert.deepEqual(runPackage({ action, runtime, identifier: 'demo-mcp' }), { ok: true });
  assert.deepEqual(tabs, [['Update demo-mcp', 'uv tool upgrade demo-mcp'], ['Remove demo-mcp', 'uv tool uninstall demo-mcp'], ['Update demo-mcp', 'pipx upgrade demo-mcp'], ['Remove demo-mcp', 'pipx uninstall demo-mcp']]);
  assert.deepEqual(rows, {});
  runPackage({ action: 'install', runtime: 'uv', identifier: 'Demo_mcp' });
  runPackage({ action: 'install', runtime: 'uv', identifier: 'demo-mcp' });
  assert.deepEqual(rows, { [INSTALLED_KEY]: { installed: ['uv:demo-mcp'] } });
  init({ home: HOME, openTab: () => false, getSetting: () => null, setSetting: () => assert.fail('nothing was opened') });
  runPackage({ action: 'install', runtime: 'uv', identifier: 'other' });
});

test('a server entry uses a tool by its program, or by its package through a runner', () => {
  const tool = { name: 'Demo_mcp', commands: ['demo-server.exe'] };
  const stdio = (command, ...args) => ({ transport: 'stdio', command, args });
  for (const e of [stdio('demo-server'), stdio('X:\\bin\\Demo-Server.EXE'), stdio('/bin/demo-server', '--x'), stdio('cmd', '/c', 'demo-server'), stdio('uvx', 'demo-mcp@latest'),
    stdio('uvx', '--from', 'demo_mcp==1.2', 'x'), stdio('uvx', '--from=demo-mcp', 'x'), stdio('uvx', '--python', '3.12', 'demo-mcp[all]'), stdio('uv', 'tool', 'run', 'demo.mcp'), stdio('pipx', 'run', 'demo-mcp'),
    stdio('pipx', 'run', '--spec', 'demo-mcp', 'x'), stdio('cmd.exe', '/d', '/c', 'uvx', 'demo-mcp'), stdio('cmd', '/c', 'demo-server --x'), stdio('cmd', '/c', 'X:\\a b\\demo-server.exe'), stdio('cmd', '/c', '"X:\\a b\\demo-server.exe" --x'), stdio('cmd', '/c', 'X:\\a b\\demo-server.exe', '--x'),
    stdio('uvx', '--constraint', 'c.txt', 'demo-mcp'), stdio('uv', '--quiet', 'tool', 'run', 'demo-mcp'), stdio('uv', '--directory', 'x', 'tool', 'run', 'demo-mcp'), stdio('env', '-u', 'FOO', 'demo-server'), stdio('env', '-i', 'A=1', 'uvx', 'demo-mcp')]) assert.equal(entryUses(e, tool), true, JSON.stringify(e));
  for (const e of [stdio('node', 'demo-server'), stdio('uvx', 'demo-mcp-extra'), stdio('other'), stdio('uvx', 'other', 'demo-mcp'), stdio('uvx', '--with', 'demo-mcp', 'other'), stdio('uv', 'run', 'demo-mcp'), stdio('uvx'), stdio('uvx', '--from'), stdio('cmd', '/c'), stdio('env', 'A=1'), { transport: 'http', url: 'https://example.invalid/demo-mcp' }]) assert.equal(entryUses(e, tool), false, JSON.stringify(e));
});

test('a tool says which projects name it and how many sessions run there; one nobody knows is not called a server', async () => {
  const entry = (command) => [{ name: 'demo', transport: 'stdio', command }];
  const listed = 'demo-mcp v1\n- demo-mcp\nold-mcp v2\n- old-mcp\nblack v3\n- black\n';
  init({
    home: HOME, resolveCommands: found({ uv: at('uv'), pipx: { state: 'missing' } }), execFile: (f, a, o, cb) => { cb(null, listed); return { stdin: { end() {} } }; },
    getSetting: (k) => (k === INSTALLED_KEY ? { installed: ['uv:old-mcp', 7] } : null),
    listSettings: (prefix) => [
      ['/work/b', { externalMcpServers: entry('demo-mcp') }],
      ['/work/a', { displayName: ' Alpha ', externalMcpServers: entry('demo-mcp') }],
      ['/work/a/.claude/worktrees/x', { externalMcpServers: entry('black') }],
      ['/work/gone', { externalMcpServers: entry('black') }],
      ['/work/c', null], ['/work/d', { externalMcpServers: 'x' }],
      ['/one/app', { externalMcpServers: entry('demo-mcp') }], ['/two/app', { externalMcpServers: entry('demo-mcp') }],
    ].map(([p, value]) => ({ key: prefix + p, value })),
    getProjectStates: () => new Map([['/work/gone', { removedAt: 1 }], ['/work/a', { removedAt: null }]]),
    activeSessions: new Map([{ projectPath: '/work/a' }, { projectPath: '/work/a/.claude/worktrees/x' }, { projectPath: '/work/a', isPlainTerminal: true },
      { projectPath: '/work/b', exited: true }, { projectPath: '/work/z' }, {}].map((v, n) => [n, v])),
  });
  const { tools } = (await installedPackages()).uv;
  assert.deepEqual(tools.map((t) => [t.name, t.known, t.projects]), [
    ['demo-mcp', true, [{ name: 'Alpha', sessions: 2 }, { name: 'app (in one)', sessions: 0 }, { name: 'app (in two)', sessions: 0 }, { name: 'b', sessions: 0 }]],
    ['old-mcp', true, []],
    ['black', false, []],
  ]);
});

test('the two handlers', async () => {
  const handlers = {};
  registerIpc({ handle: (name, fn) => { handlers[name] = fn; } });
  assert.deepEqual(Object.keys(handlers).sort(), ['mcp-package-run', 'mcp-packages-installed']);
  init({ resolveCommands: found({}), openTab: () => true });
  assert.deepEqual(await handlers['mcp-packages-installed']({}), { uv: { state: 'unknown' }, pipx: { state: 'unknown' } });
  assert.deepEqual(handlers['mcp-package-run']({}, { action: 'install', runtime: 'uv', identifier: 'demo-mcp' }), { ok: true });
});
