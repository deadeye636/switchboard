// Installing an MCP server from the Marketplace (#977 T3, spec 38): the command main builds, where it runs, and what
// uv and pipx say they hold. No package manager is started and nothing is installed here.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const HOME = require('node:os').tmpdir();   // a folder that is there
const {
  init, registerIpc, installedPackages, runPackage, entryUses, INSTALLED_KEY, parseUv, parsePipx, readNpm, BAD_PACKAGE, NO_WINDOW, NO_HOME, IN_WSL,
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
  assert.deepEqual(await installedPackages(), { npm: { state: 'unknown' }, uv: { state: 'ok', tools: [{ id: 'demo-mcp', name: 'demo-mcp', version: '1', commands: ['demo-mcp'], projects: [], known: false, update: 'uv tool upgrade demo-mcp', remove: 'uv tool uninstall demo-mcp' }] }, pipx: { state: 'missing' } });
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
  assert.deepEqual(failed, { npm: { state: 'unknown' }, uv: { state: 'unknown' }, pipx: { state: 'unknown', onPath: true } });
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
  const bad = [undefined, null, 'x', {}, { runtime: 'uv' }, { identifier: 'demo-mcp' }, { action: 'install', runtime: 'bun', identifier: 'demo-mcp' }, { runtime: 'uv', identifier: 'demo-mcp' }, { action: 'run', runtime: 'uv', identifier: 'demo-mcp' }, { action: 'constructor', runtime: 'uv', identifier: 'demo-mcp' }, { runtime: 'constructor', identifier: 'demo-mcp' },
    ...['a b', 'a;b', '-flag', '@x/y', 'a[extra]', '$(x)', 'a\nb', '', 7, ['a']].flatMap(identifier => ['install', 'update', 'remove'].flatMap(action => ['uv', 'npm'].filter(runtime => runtime === 'uv' || identifier !== '@x/y').map(runtime => ({ action, runtime, identifier }))))];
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
  assert.deepEqual(await installedPackages(), { npm: { state: 'unknown' }, uv: { state: 'unknown', onPath: true }, pipx: { state: 'ok', tools: [] } });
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
    stdio('uvx', '--constraint', 'c.txt', 'demo-mcp'), stdio('uv', '--quiet', 'tool', 'run', 'demo-mcp'), stdio('uv', '--directory', 'x', 'tool', 'run', 'demo-mcp'), stdio('env', '-u', 'FOO', 'demo-server'), stdio('env', '-i', 'A=1', 'uvx', 'demo-mcp')]) assert.equal(entryUses(e, tool, 'uv'), true, JSON.stringify(e));
  for (const e of [stdio('node', 'demo-server'), stdio('uvx', 'demo-mcp-extra'), stdio('other'), stdio('uvx', 'other', 'demo-mcp'), stdio('uvx', '--with', 'demo-mcp', 'other'), stdio('uv', 'run', 'demo-mcp'), stdio('uvx'), stdio('uvx', '--from'), stdio('cmd', '/c'), stdio('env', 'A=1'), { transport: 'http', url: 'https://example.invalid/demo-mcp' }]) assert.equal(entryUses(e, tool, 'uv'), false, JSON.stringify(e));
});

test('npm says where its folder is, once, and the packages in it are read: programs, version, links, aliases, broken ones', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const top = fs.mkdtempSync(path.join(HOME, 'sb-npm-root-'));
  const root = path.join(top, 'node_modules');
  const put = (dir, pkg) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'package.json'), typeof pkg === 'string' ? pkg : JSON.stringify(pkg)); };
  try {
    put(path.join(root, '@demo', 'mcp'), { name: '@demo/mcp', version: '1.0.0', bin: 'cli.js' });
    put(path.join(root, 'plain'), { name: 'plain', version: '2.0.0', bin: { one: 'a.js', two: 'b.js' } });
    put(path.join(root, 'alias'), { name: 'real', version: '3.0.0' });
    put(path.join(root, 'broken'), '{');
    put(path.join(root, '.hidden'), { name: '.hidden' });
    fs.mkdirSync(path.join(root, 'empty'));
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    put(path.join(root, 'marked'), '\uFEFF{"name":"marked","version":"5.0.0","bin":["a"]}');
    fs.symlinkSync(path.join(top, 'dev', 'nowhere'), path.join(root, 'dangling'), 'junction');
    put(path.join(top, 'dev', 'scope', 'in'), { name: '@far/in', version: '1' });
    fs.symlinkSync(path.join(top, 'dev', 'scope'), path.join(root, '@far'), 'junction');
    fs.mkdirSync(path.join(root, '@left'));
    put(path.join(top, 'dev', 'linked'), { name: 'linked', version: '0.0.1' });
    fs.symlinkSync(path.join(top, 'dev', 'linked'), path.join(root, 'linked'), 'junction');
    let asked = 0;
    let answer = [null, `some notice\n${root}\n`];
    const start = (extra) => init({ home: HOME, resolveCommands: found({ npm: { state: 'found', resolved: '/bin/npm' } }), execFile: (f, a, o, cb) => { asked += 1; assert.deepEqual(a.slice(0, 2), ['root', '-g']); cb(...answer); return { stdin: { end() {} } }; }, ...extra });
    start();
    const { npm } = await installedPackages('npm');
    const by = Object.fromEntries(npm.tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(by).sort(), ['@demo/mcp', '@far/in', 'alias', 'broken', 'dangling', 'linked', 'marked', 'plain']);
    assert.deepEqual([by.marked.version, by.marked.commands, by.marked.update], ['5.0.0', [], 'npm install -g marked@latest']);
    assert.deepEqual([by['@demo/mcp'].commands, by['@demo/mcp'].version, by['@demo/mcp'].update], [['mcp'], '1.0.0', 'npm install -g "@demo/mcp@latest"']);
    assert.deepEqual(by.plain.commands, ['one', 'two']);
    for (const name of ['alias', 'linked', 'broken', 'dangling']) assert.equal(by[name].remove, `npm uninstall -g ${name}`);
    for (const name of ['alias', 'linked', 'broken', 'dangling', '@far/in']) assert.deepEqual([by[name].foreign, by[name].update], [true, undefined], name);
    assert.equal(by.broken.version, '');
    assert.ok(!JSON.stringify(npm).includes('sb-npm-root-'), 'no folder reaches the page');
    await installedPackages('npm');
    assert.equal(asked, 1, 'a read of npm alone takes the last folder');
    await installedPackages();
    assert.equal(asked, 2, 'a read of all asks again');
    fs.rmSync(path.join(root, 'plain'), { recursive: true });
    assert.ok(!(await installedPackages('npm')).npm.tools.some((t) => t.name === 'plain'), 'and read every time');

    const moved = path.join(top, 'moved');
    put(path.join(moved, 'late'), { name: 'late', version: '1.0.0' });
    fs.renameSync(root, `${root}-old`);
    answer = [null, moved];
    assert.deepEqual((await installedPackages('npm')).npm.tools.map((t) => t.name), ['late'], 'a folder that is gone is asked for anew');
    fs.renameSync(`${root}-old`, root);
    answer = [null, root];

    start({ isForeignNetworkPath: (p) => p.includes('linked') });
    assert.deepEqual((await installedPackages('npm')).npm.tools.filter((t) => t.name === 'linked').map((t) => [t.version, t.foreign]), [['', true]], 'a link to a share is not followed');
    start({ isForeignNetworkPath: (p) => p === root });
    assert.deepEqual(await installedPackages('npm'), { npm: { state: 'unknown', onPath: true } });
    for (answer of [[null, 'not a folder\n'], [null, ''], [Object.assign(new Error('x'), { code: 1 }), root]]) {
      start();
      assert.deepEqual(await installedPackages('npm'), { npm: { state: 'unknown', onPath: true } }, String(answer[1]));
    }
    assert.equal(await readNpm(path.join(top, 'nothing')), null);
    answer = [null, path.join(top, 'nothing')];
    start();
    assert.deepEqual(await installedPackages('npm'), { npm: { state: 'ok', tools: [] } });
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test('npm types its own commands, a scoped name in double quotes, and remembers a name as it stands', () => {
  const tabs = [];
  const rows = {};
  init({ home: HOME, openTab: (t) => { tabs.push(t.command); return true; }, getSetting: (k) => rows[k], setSetting: (k, v) => { rows[k] = v; } });
  for (const identifier of ['demo_mcp', '@demo/mcp']) for (const action of ['install', 'update', 'remove']) assert.deepEqual(runPackage({ action, runtime: 'npm', identifier }), { ok: true });
  assert.deepEqual(tabs, ['npm install -g demo_mcp', 'npm install -g demo_mcp@latest', 'npm uninstall -g demo_mcp',
    'npm install -g "@demo/mcp"', 'npm install -g "@demo/mcp@latest"', 'npm uninstall -g "@demo/mcp"']);
  assert.deepEqual(rows[INSTALLED_KEY], { installed: ['npm:demo_mcp', 'npm:@demo/mcp'] });
});

test('an npm server is found by its program, through npx or npm exec, and by a file in its own folder', () => {
  init({ env: { SB_TEST_G: '/g' } });
  const tool = { name: '@demo/mcp', commands: ['demo-server'], folder: '/g/node_modules/@demo/mcp' };
  const stdio = (command, ...args) => ({ transport: 'stdio', command, args });
  for (const e of [stdio('demo-server'), stdio('npx', '-y', '@demo/mcp@latest'), stdio('npx.cmd', '@demo/mcp'), stdio('cmd', '/c', 'npx', '-y', '@demo/mcp'), stdio('npx', '-p', '@demo/mcp', 'x'),
    stdio('npx', '--package=@demo/mcp@1', 'x'), stdio('npm', 'exec', '--', '@demo/mcp'), stdio('npm', '--loglevel', 'error', 'x', '@demo/mcp'), stdio('node', '/g/node_modules/@demo/mcp/dist/index.js'), stdio('npx', '-p', 'other', '-p', '@demo/mcp', 'x'), stdio('npx', '-y', 'demo-server'),
    stdio('node', '--import=/g/node_modules/@demo/mcp/hook.js', 'x.js'), stdio('node', '${SB_TEST_G}/node_modules/@demo/mcp/i.js')]) assert.equal(entryUses(e, tool, 'npm'), true, JSON.stringify(e));
  for (const e of [stdio('npx', '@demo/mcp-other'), stdio('npx', 'other', '@demo/mcp'), stdio('uvx', '@demo/mcp'), stdio('npm', 'install', '@demo/mcp'), stdio('npx', '-p', 'demo-server', 'z'), stdio('node', '/work/node_modules/@demo/mcp/dist/index.js'), stdio('npx')]) assert.equal(entryUses(e, tool, 'npm'), false, JSON.stringify(e));
  const same = { name: 'demo-mcp', commands: [] };
  assert.equal(entryUses(stdio('npx', 'demo_mcp'), same, 'npm'), false, 'two names to npm');
  assert.equal(entryUses(stdio('uvx', 'demo-mcp'), same, 'npm'), false, 'the other registry\'s package');
  assert.equal(entryUses(stdio('npx', 'x'), { name: 'npm', commands: ['npm', 'npx'] }, 'npm'), false, 'a launcher is no server');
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
  assert.deepEqual(await handlers['mcp-packages-installed']({}), { uv: { state: 'unknown' }, pipx: { state: 'unknown' }, npm: { state: 'unknown' } });
  assert.deepEqual(await handlers['mcp-packages-installed']({}, 'npm'), { npm: { state: 'unknown' } }, 'one manager alone');
  assert.deepEqual(handlers['mcp-package-run']({}, { action: 'install', runtime: 'uv', identifier: 'demo-mcp' }), { ok: true });
});
