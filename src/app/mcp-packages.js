'use strict';
// Installing, updating and removing an MCP server from the Marketplace, and what `uv`, `pipx` and npm's global
// folder hold (#977, spec 38).
//
// THE COMMAND IS BUILT HERE, never taken. The settings window names an action, a runtime and a package; `packageCommand`
// (mcp-registry.js) checks the name against the PyPI rule and the token rule and builds the line, the same one the page
// showed in its question. It is typed into an ordinary terminal tab of the main window, where the user sees it run and
// can stop it. This module starts no package manager to change anything.
//
// IT RUNS IN THE HOME FOLDER, not in the project the tab belongs to: cmd.exe looks a bare name up in the working
// directory before PATH, so a repository's own `uv.exe` would run (CLAUDE.md reflex 10).
//
// WHAT IS INSTALLED is asked of the managers themselves (`uv tool list`, `pipx list --json`, `npm root -g`), by the full path PATH
// gives, with a time limit. A finished command is not taken as proof, and "could not be asked" is an answer of its own.
// npm only says where its global folder is, and the packages in it are read here: `npm ls -g` took 13 to 30 s on a busy
// machine and `npm root -g` 3 to 5, and the folder also shows what is a link or goes by another name.
//
// WHICH OF THEM ARE MCP SERVERS no manager knows. A tool is `known` when its install was started from here (the
// list under INSTALLED_KEY) or a project names it as a server. Who uses it is read from the projects' server lists and
// the running sessions of those projects. A CLI's own configuration and a terminal are not looked at.
//
// Electron-free and db-free: everything the world supplies arrives through `init`.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { resolveCommands } = require('./path-resolve');
const { packageCommand } = require('./mcp-registry');
const { MANAGER_REGISTRY, packageKey } = require('../shared/mcp-addon-catalog');
const { SETTING_KEY, validateExternalMcpServers } = require('./external-mcp');
const { settingsOwnerPath, worktreeRootOf } = require('../shared/worktree-path');
const { closeProbeStdin, absoluteSystemShell } = require('./terminal/shell-profiles');

const MAX_BYTES = 4 * 1024 * 1024;
const ASK = {
  uv: { args: ['tool', 'list', '--color', 'never'], timeoutMs: 10000 },
  pipx: { args: ['list', '--json'], timeoutMs: 10000 },
  npm: { args: ['root', '-g', '--no-update-notifier'], timeoutMs: 30000 },
};
const RUNTIMES = Object.keys(ASK);

const ACTIONS = { install: 'Install', update: 'Update', remove: 'Remove' };
const INSTALLED_KEY = 'mcp-packages';   // { installed: ['<runtime>:<package>'] }, a settings row of its own
const MAX_INSTALLED = 200;

const BAD_PACKAGE = 'This package cannot be managed from here.';
const NO_WINDOW = 'The main window is not open.';
const NO_HOME = 'Your home folder cannot be reached, and the command runs there.';
const IN_WSL = 'Your terminal shell is WSL, and this command is for Windows. Copy the command, or choose another terminal shell.';

let ctx = {};
let npmRoot = null;   // { file, root } of the last answer, for a read of npm alone

/**
 * @param {object} context `{ log, isForeignNetworkPath(p), terminalShellIsWsl(projectPath), openTab({ projectPath, name, command, cwd }) -> boolean,
 *   getSetting(key), setSetting(key, value), listSettings(prefix), getProjectStates(), activeSessions }`
 *   and, for tests, `{ execFile, resolveCommands, env, home, platform }`
 */
function init(context = {}) {
  ctx = context;
  npmRoot = null;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/** `uv tool list`: a line `name vVersion` per tool, below it a line `- command` per executable. */
function parseUv(text) {
  const tools = [];
  for (const line of String(text).replace(ANSI, '').split(/\r?\n/)) {
    const head = /^([A-Za-z0-9][A-Za-z0-9._-]*) v(\S+)/.exec(line);
    if (head) { tools.push({ name: head[1], version: head[2], commands: [] }); continue; }
    const command = /^- (\S+)/.exec(line);
    if (command && tools.length) tools[tools.length - 1].commands.push(command[1]);
  }
  return tools;
}

/** `pipx list --json`: `{ venvs: { <name>: { metadata: { main_package: { package, package_version, apps } } } } }`. */
function parsePipx(text) {
  const body = JSON.parse(text);
  if (!body || typeof body !== 'object' || !body.venvs || typeof body.venvs !== 'object') throw new Error('pipx list has no venvs');
  const tools = [];
  for (const [venvName, venv] of Object.entries(body.venvs)) {
    const main = venv && venv.metadata && venv.metadata.main_package;
    if (!main || typeof main.package !== 'string') continue;
    tools.push({
      // pipx updates and removes by the environment's name, which an install with a suffix makes another one.
      ...(venvName === main.package ? {} : { handle: venvName }),
      name: main.package,
      version: typeof main.package_version === 'string' ? main.package_version : '',
      commands: (Array.isArray(main.apps) ? main.apps : []).filter((a) => typeof a === 'string'),
    });
  }
  return tools;
}

const NO_PACKAGE = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/** One folder of npm's global root as a tool, or null when it holds no package. */
async function npmPackage(root, name, isLink) {
  const folder = path.join(root, name);
  // There, but not to be read or not npm's own: it can be removed, and it is not updated, because the registry's package of
  // this name may be another one (`npm link`, an alias).
  const unread = { name, version: '', commands: [], folder, foreign: true };
  let pkg = null;
  try {
    // A link can lead to a network share, and reading there talks to its host.
    if (isLink && ctx.isForeignNetworkPath && ctx.isForeignNetworkPath(await fs.promises.readlink(folder))) return unread;
    pkg = JSON.parse((await fs.promises.readFile(path.join(folder, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
  } catch (err) {
    if (!isLink && err && NO_PACKAGE.has(err.code)) return null;
  }
  if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string') return unread;
  const bin = typeof pkg.bin === 'string' ? [pkg.name.split('/').pop()] : pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin) ? Object.keys(pkg.bin) : [];
  return { name, version: typeof pkg.version === 'string' ? pkg.version : '', commands: bin, folder, ...(isLink || pkg.name !== name ? { foreign: true } : {}) };
}

/** The packages in npm's global folder, or null when there is no such folder. */
async function readNpm(root) {
  const list = async (dir) => {
    try { return (await fs.promises.readdir(dir, { withFileTypes: true })).filter((d) => !d.name.startsWith('.') && (d.isDirectory() || d.isSymbolicLink())); } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  };
  const top = await list(root);
  if (!top) return null;
  const found = [];
  for (const d of top) {
    if (!d.name.startsWith('@')) found.push([d.name, d.isSymbolicLink()]);
    else for (const inner of (await list(path.join(root, d.name))) || []) found.push([`${d.name}/${inner.name}`, d.isSymbolicLink() || inner.isSymbolicLink()]);
  }
  return (await Promise.all(found.map(([name, isLink]) => npmPackage(root, name, isLink)))).filter(Boolean);
}

/** npm's global packages. The folder is asked for on every read of all managers; a read of npm alone takes the last answer. */
async function npmTools(file, alone) {
  const read = () => {
    if (ctx.isForeignNetworkPath && ctx.isForeignNetworkPath(npmRoot.root)) throw new Error('npm root is on a network share');
    return readNpm(npmRoot.root);
  };
  const before = alone && npmRoot && npmRoot.file === file ? await read() : null;
  if (before) return before;
  const root = String(await run('npm', file)).trim().split(/\r?\n/).pop();
  if (!path.isAbsolute(root)) throw new Error('npm root is no folder');
  npmRoot = { file, root };
  return (await read()) || [];   // no folder: nothing was ever installed
}

/** What one manager holds, asked of the program at `file`. Throws when it gives no usable answer. */
async function toolsOf(runtime, file, alone) {
  if (runtime === 'npm') return npmTools(file, alone);
  return (runtime === 'uv' ? parseUv : parsePipx)(await run(runtime, file));
}

function run(runtime, file) {
  let { args } = ASK[runtime];
  let verbatim = false;
  if (/\.(cmd|bat)$/i.test(file)) {
    // A batch shim (npm on Windows, and pyenv-win makes them) starts through cmd.exe only, which expands %NAME% inside quotes too.
    if (/[%"]/.test(file)) return Promise.reject(new Error('the shim path cannot be quoted for cmd.exe'));
    args = ['/d', '/s', '/c', `""${file}" ${args.join(' ')}"`];
    file = absoluteSystemShell('cmd.exe', { platform: ctx.platform || process.platform });
    verbatim = true;
  }
  return new Promise((resolve, reject) => {
    const child = (ctx.execFile || execFile)(file, args, {
      cwd: ctx.home || os.homedir(), timeout: ASK[runtime].timeoutMs, maxBuffer: MAX_BYTES, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: verbatim,
    }, (err, stdout) => {
      // pipx exits non-zero when one of its environments is broken and still prints the whole list; its parser refuses
      // anything that is not that list. The others' text has no such check, so there a failure stays a failure.
      if (err && !(runtime === 'pipx' && typeof err.code === 'number' && stdout)) reject(err);
      else resolve(stdout);
    });
    closeProbeStdin(child);
  });
}

/** How a package is remembered: by its manager, in one spelling. */
const hereKey = (runtime, name) => `${runtime}:${packageKey(MANAGER_REGISTRY[runtime], name)}`;
/** The program a command names: no folder, no Windows extension. */
const programOf = (command) => String(command).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
const folderKey = (p) => { const s = p.replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
// What starts something else. One of these is never the server itself, also when npm or uv holds it as a package.
const LAUNCHERS = new Set(['uv', 'uvx', 'pipx', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'deno', 'node', 'python', 'python3', 'py']);
// Options that take a value: the token after one is not the package.
const PY_VALUES = new Set(['--with', '-w', '--with-editable', '--with-requirements', '--python', '-p', '--python-platform', '--index', '--default-index',
  '--index-url', '-i', '--extra-index-url', '--find-links', '-f', '--index-strategy', '--keyring-provider', '--resolution', '--prerelease', '--exclude-newer',
  '--constraints', '--constraint', '-c', '--reinstall-package', '--allow-insecure-host', '--no-binary-package', '--no-build-package', '--no-build-isolation-package', '--config-settings-package',
  '--fork-strategy', '--torch-backend', '--overrides', '--build-constraints', '-b', '--config-setting', '-C', '--link-mode', '--refresh-package', '--upgrade-package', '-P',
  '--env-file', '--cache-dir', '--directory', '--project', '--config-file', '--color', '--pip-args']);
const NPM_VALUES = new Set(['-c', '--call', '-w', '--workspace', '--registry', '--cache', '--prefix', '--userconfig', '--globalconfig', '--loglevel', '--script-shell']);
// Each runner: the words before the package, and the options that name the package themselves.
const RUNNERS = {
  uvx: { registry: 'pypi', leads: [[]], names: ['--from'], values: PY_VALUES },
  uv: { registry: 'pypi', leads: [['tool', 'run']], names: ['--from'], values: PY_VALUES },
  pipx: { registry: 'pypi', leads: [['run']], names: ['--spec'], values: PY_VALUES },
  npx: { registry: 'npm', leads: [[]], names: ['--package', '-p'], values: NPM_VALUES },
  npm: { registry: 'npm', leads: [['exec'], ['x']], names: ['--package', '-p'], values: NPM_VALUES },
};

/**
 * What `cmd /c …` and `env NAME=value …` start -> the token lists it can be read as. cmd may be given its whole line as
 * one argument, and that one argument may as well be a path with a space in it, so both readings are answered.
 */
function unwrapped(argv) {
  const program = programOf(argv[0] || '');
  if (program !== 'cmd' && program !== 'env') return [argv];
  let at = 1;
  if (program === 'cmd') while (at < argv.length && argv[at].startsWith('/')) at++;
  else while (at < argv.length && (argv[at].startsWith('-') || argv[at].includes('='))) at += ['-u', '--unset', '-C', '--chdir'].includes(argv[at]) ? 2 : 1;
  const rest = argv.slice(at);
  if (!rest.length) return [];
  const line = program === 'cmd' && rest.length === 1 ? (rest[0].match(/"[^"]*"|\S+/g) || []).map((t) => t.replace(/"/g, '')) : [];
  return [...unwrapped(rest), ...(line.length ? unwrapped(line) : [])];
}

/**
 * The packages a runner takes -> { registry, names, program } without version and extras, or null. `npx -p a -p b x` takes
 * two. `program` is the bare word that stood where a package does, '' when an option named the package.
 */
function runnerPackage([command, ...args]) {
  const program = programOf(command || '');
  if (!Object.hasOwn(RUNNERS, program)) return null;
  const { registry, leads, names, values } = RUNNERS[program];
  // Options may stand before the runner's own words too (`uv --quiet tool run`).
  let at = 0;
  if (leads[0].length) while (at < args.length && args[at].startsWith('-')) at += values.has(args[at]) ? 2 : 1;
  const lead = leads.find((words) => words.every((word, i) => args[at + i] === word));
  if (!lead) return null;
  const rest = args.slice(at + lead.length);
  const specs = [];
  let bareWord = '';
  for (let i = 0; i < rest.length; i++) {
    const [option, value] = rest[i].split(/=(.*)/s);
    if (names.includes(option)) specs.push(value === undefined ? rest[++i] || '' : value);
    else if (values.has(rest[i])) i++;
    // The first bare word is the package, or the program to run when an option has named the package.
    else if (!rest[i].startsWith('-')) { if (!specs.length) specs.push(bareWord = rest[i]); break; }
  }
  // `@scope/name@1.2`: the first `@` of an npm name is part of it.
  const bare = (spec) => (registry === 'npm' ? spec.replace(/(?!^)@.*$/s, '') : spec.split(/[@=<>~![;\s]/)[0]);
  return { registry, names: specs.map(bare).filter(Boolean), program: bareWord.toLowerCase() };
}

/**
 * Whether a project's server entry starts this tool: by its program, by its package through a runner (uvx, uv tool run,
 * pipx run, npx, npm exec), or by a file in its folder (`node …/node_modules/<name>/…`).
 */
function entryUses(entry, tool, runtime) {
  if (entry.transport !== 'stdio') return false;
  const registry = MANAGER_REGISTRY[runtime];
  const programs = tool.commands.map(programOf).filter((p) => !LAUNCHERS.has(p));
  const inFolder = tool.folder ? `${folderKey(tool.folder)}/` : '';
  return unwrapped([entry.command, ...entry.args]).some((argv) => {
    if (programs.includes(programOf(argv[0]))) return true;
    // `--import=<file>` as well as a bare path, and `${VAR}` the way a launch fills it in.
    const inside = (a) => folderKey(a.slice(a.startsWith('-') ? a.indexOf('=') + 1 : 0).replace(/\$\{(\w+)\}/g, (whole, name) => (ctx.env || process.env)[name] || whole)).startsWith(inFolder);
    if (inFolder && argv.some(inside)) return true;
    const taken = runnerPackage(argv);
    if (!taken || taken.registry !== registry) return false;
    // npx runs a global package's program by the program's name too.
    return taken.names.some((n) => packageKey(registry, n) === packageKey(registry, tool.name)) || (registry === 'npm' && programs.includes(taken.program));
  });
}

/** The projects with a server list -> [{ name, servers, sessions }], `sessions` being how many CLI sessions run in each. */
function projectsWithServers() {
  const running = new Map();
  for (const s of ctx.activeSessions ? ctx.activeSessions.values() : []) {
    if (s.exited || s.isPlainTerminal || !s.projectPath) continue;
    const key = folderKey(settingsOwnerPath(s.projectPath));
    running.set(key, (running.get(key) || 0) + 1);
  }
  const states = ctx.getProjectStates ? ctx.getProjectStates() : new Map();
  const out = [];
  for (const { key, value: blob } of ctx.listSettings ? ctx.listSettings('project:') : []) {
    const at = key.slice('project:'.length);
    // A worktree reads its project's list. A project taken off the list keeps its blob, and what it named uses nothing.
    if (!blob || typeof blob !== 'object' || worktreeRootOf(at) || (states.get(at) || {}).removedAt) continue;
    const { servers } = validateExternalMcpServers(blob[SETTING_KEY]);
    if (!servers.length) continue;
    const shown = typeof blob.displayName === 'string' ? blob.displayName.trim() : '';
    const folders = at.split(/[\\/]/).filter(Boolean);
    out.push({ name: shown || folders.at(-1) || at, parent: folders.at(-2) || '', servers, sessions: running.get(folderKey(at)) || 0 });
  }
  const times = new Map();
  for (const p of out) times.set(p.name, (times.get(p.name) || 0) + 1);
  for (const p of out) if (times.get(p.name) > 1 && p.parent) p.name = `${p.name} (in ${p.parent})`;
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const installedHere = () => {
  const row = ctx.getSetting ? ctx.getSetting(INSTALLED_KEY) : null;
  return row && Array.isArray(row.installed) ? row.installed.filter((k) => typeof k === 'string') : [];
};

/** A tool as a manager lists it -> with who uses it, whether it is a server we know of, and the commands to manage it. */
function described(runtime, tool, projects, here) {
  const id = tool.handle || tool.name;
  const users = projects.filter((p) => p.servers.some((s) => entryUses(s, tool, runtime))).map(({ name, sessions }) => ({ name, sessions }));
  const update = tool.foreign ? null : packageCommand('update', runtime, id);
  const remove = packageCommand('remove', runtime, id);
  return {
    id, name: tool.name, version: tool.version, commands: tool.commands, projects: users,
    known: users.length > 0 || here.has(hereKey(runtime, tool.name)),
    ...(update ? { update } : {}), ...(remove ? { remove } : {}), ...(tool.foreign ? { foreign: true } : {}),
  };
}

/**
 * What each manager holds. -> { uv: Answer, pipx: Answer, npm: Answer }
 * Answer: { state: 'ok', tools: [Tool] } | { state: 'missing' } (not on PATH, with evidence)
 *   | { state: 'unknown', onPath? } (not found but not sure, or `onPath` and it could not be asked).
 * Tool: { id, name, version, commands, projects: [{ name, sessions }], known, update?, remove?, foreign? }: `update` and
 * `remove` are the command lines, and `foreign` is one npm did not take from the registry under this name.
 * With `only`, one manager is asked and answered for: npm takes seconds to start, and a question about a uv tool needs none of it.
 */
async function installedPackages(only) {
  const find = ctx.resolveCommands || resolveCommands;
  const asked = RUNTIMES.includes(only) ? [only] : RUNTIMES;
  const found = await find(asked, { env: ctx.env || process.env, isForeignNetworkPath: ctx.isForeignNetworkPath });
  const projects = projectsWithServers();
  const here = new Set(installedHere());
  const out = {};
  await Promise.all(asked.map(async (runtime) => {
    const at = found.get(runtime);
    if (!at || at.state !== 'found') { out[runtime] = { state: at && at.state === 'missing' ? 'missing' : 'unknown' }; return; }
    try {
      const tools = await toolsOf(runtime, at.resolved, asked.length === 1);
      out[runtime] = { state: 'ok', tools: tools.map((t) => described(runtime, t, projects, here)) };
    } catch (err) {
      // The message can carry paths of the machine, so it goes to the log only.
      if (ctx.log && ctx.log.debug) ctx.log.debug(`[mcp-packages] ${runtime} could not be asked: ${(err && (err.code || err.message)) || err}`);
      out[runtime] = { state: 'unknown', onPath: true };
    }
  }));
  return out;
}

/** Type the command for one package into a terminal tab. The user was asked before. -> { ok: true } | { ok: false, reason } */
function runPackage(request) {
  const { action, runtime, identifier, projectPath } = request && typeof request === 'object' ? request : {};
  const command = packageCommand(action, runtime, identifier);
  if (!command) return { ok: false, reason: BAD_PACKAGE };
  const project = typeof projectPath === 'string' && projectPath ? projectPath : null;
  // Without a project the main window picks one, and the shell goes by project: then only the start itself can say WSL
  // (`hostShellOnly` in terminal/spawn.js), and it does so in the tab.
  if (project && ctx.terminalShellIsWsl && ctx.terminalShellIsWsl(project)) return { ok: false, reason: IN_WSL };
  // A launch falls back to the project when its folder is gone, which is the one place this may not run.
  const home = ctx.home || os.homedir();
  if (!fs.existsSync(home)) return { ok: false, reason: NO_HOME };
  const opened = ctx.openTab && ctx.openTab({ projectPath: project, name: `${ACTIONS[action]} ${identifier}`, command, cwd: home });
  if (!opened) return { ok: false, reason: NO_WINDOW };
  // Kept after a removal too: whether it is there is the manager's answer, and a removal can fail.
  const key = hereKey(runtime, identifier);
  const here = installedHere();
  if (action === 'install' && ctx.setSetting && !here.includes(key)) ctx.setSetting(INSTALLED_KEY, { installed: [...here, key].slice(-MAX_INSTALLED) });
  if (ctx.log && ctx.log.info) ctx.log.info(`[mcp-packages] ${action} of ${identifier} with ${runtime} handed to a terminal tab`);
  return { ok: true };
}

function registerIpc(ipc) {
  ipc.handle('mcp-packages-installed', (_event, only) => installedPackages(only));
  ipc.handle('mcp-package-run', (_event, request) => runPackage(request));
}

module.exports = { init, registerIpc, installedPackages, runPackage, entryUses, INSTALLED_KEY, parseUv, parsePipx, readNpm, BAD_PACKAGE, NO_WINDOW, NO_HOME, IN_WSL };
