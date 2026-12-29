'use strict';
// Installing, updating and removing an MCP server from the Marketplace, and what `uv` and `pipx` hold (#977, spec 38).
//
// THE COMMAND IS BUILT HERE, never taken. The settings window names an action, a runtime and a package; `packageCommand`
// (mcp-registry.js) checks the name against the PyPI rule and the token rule and builds the line, the same one the page
// showed in its question. It is typed into an ordinary terminal tab of the main window, where the user sees it run and
// can stop it. This module starts no package manager to change anything.
//
// IT RUNS IN THE HOME FOLDER, not in the project the tab belongs to: cmd.exe looks a bare name up in the working
// directory before PATH, so a repository's own `uv.exe` would run (CLAUDE.md reflex 10).
//
// WHAT IS INSTALLED is asked of the managers themselves (`uv tool list`, `pipx list --json`), by the full path PATH
// gives, with a time limit. A finished command is not taken as proof, and "could not be asked" is an answer of its own.
//
// WHICH OF THEM ARE MCP SERVERS neither manager knows. A tool is `known` when its install was started from here (the
// list under INSTALLED_KEY) or a project names it as a server. Who uses it is read from the projects' server lists and
// the running sessions of those projects. A CLI's own configuration and a terminal are not looked at.
//
// Electron-free and db-free: everything the world supplies arrives through `init`.

const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { resolveCommands } = require('./path-resolve');
const { packageCommand } = require('./mcp-registry');
const { SETTING_KEY, validateExternalMcpServers } = require('./external-mcp');
const { settingsOwnerPath, worktreeRootOf } = require('../shared/worktree-path');
const { closeProbeStdin, absoluteSystemShell } = require('./terminal/shell-profiles');

const TIMEOUT_MS = 10000;
const MAX_BYTES = 4 * 1024 * 1024;
const LIST_ARGS = {
  uv: ['tool', 'list', '--color', 'never'],
  pipx: ['list', '--json'],
};
const RUNTIMES = Object.keys(LIST_ARGS);

const ACTIONS = { install: 'Install', update: 'Update', remove: 'Remove' };
const INSTALLED_KEY = 'mcp-packages';   // { installed: ['<runtime>:<package>'] }, a settings row of its own
const MAX_INSTALLED = 200;

const BAD_PACKAGE = 'This package cannot be managed from here.';
const NO_WINDOW = 'The main window is not open.';
const NO_HOME = 'Your home folder cannot be reached, and the command runs there.';
const IN_WSL = 'Your terminal shell is WSL, and this command is for Windows. Copy the command, or choose another terminal shell.';

let ctx = {};

/**
 * @param {object} context `{ log, isForeignNetworkPath(p), terminalShellIsWsl(projectPath), openTab({ projectPath, name, command, cwd }) -> boolean,
 *   getSetting(key), setSetting(key, value), listSettings(prefix), getProjectStates(), activeSessions }`
 *   and, for tests, `{ execFile, resolveCommands, env, home, platform }`
 */
function init(context = {}) {
  ctx = context;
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
const PARSE = { uv: parseUv, pipx: parsePipx };

function run(runtime, file) {
  let args = LIST_ARGS[runtime];
  let verbatim = false;
  if (/\.(cmd|bat)$/i.test(file)) {
    // A batch shim (pyenv-win makes them) starts through cmd.exe only, which expands %NAME% inside quotes too.
    if (/[%"]/.test(file)) return Promise.reject(new Error('the shim path cannot be quoted for cmd.exe'));
    args = ['/d', '/s', '/c', `""${file}" ${args.join(' ')}"`];
    file = absoluteSystemShell('cmd.exe', { platform: ctx.platform || process.platform });
    verbatim = true;
  }
  return new Promise((resolve, reject) => {
    const child = (ctx.execFile || execFile)(file, args, {
      cwd: ctx.home || os.homedir(), timeout: TIMEOUT_MS, maxBuffer: MAX_BYTES, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: verbatim,
    }, (err, stdout) => {
      // pipx exits non-zero when one of its environments is broken and still prints the whole list; its parser refuses
      // anything that is not that list. uv's text has no such check, so there a failure stays a failure.
      if (err && !(runtime === 'pipx' && typeof err.code === 'number' && stdout)) reject(err);
      else resolve(stdout);
    });
    closeProbeStdin(child);
  });
}

// PyPI takes `A.b`, `a-b` and `a_b` for one package.
const pypiKey = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
/** The program a command names: no folder, no Windows extension. */
const programOf = (command) => String(command).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
const folderKey = (p) => { const s = p.replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
// Options of uvx and pipx run that take a value: the token after one is not the package.
const VALUE_OPTIONS = new Set(['--with', '-w', '--with-editable', '--with-requirements', '--python', '-p', '--python-platform', '--index', '--default-index',
  '--index-url', '-i', '--extra-index-url', '--find-links', '-f', '--index-strategy', '--keyring-provider', '--resolution', '--prerelease', '--exclude-newer',
  '--constraints', '--constraint', '-c', '--reinstall-package', '--allow-insecure-host', '--no-binary-package', '--no-build-package', '--no-build-isolation-package', '--config-settings-package',
  '--fork-strategy', '--torch-backend', '--overrides', '--build-constraints', '-b', '--config-setting', '-C', '--link-mode', '--refresh-package', '--upgrade-package', '-P',
  '--env-file', '--cache-dir', '--directory', '--project', '--config-file', '--color', '--pip-args']);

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

/** The package `uvx`, `uv tool run` or `pipx run` takes, without version and extras, or ''. */
function runnerPackage([command, ...args]) {
  const program = programOf(command || '');
  const lead = { uvx: [], uv: ['tool', 'run'], pipx: ['run'] };
  if (!Object.hasOwn(lead, program)) return '';
  // uv takes options before `tool run` too.
  let at = 0;
  while (lead[program].length && at < args.length && args[at].startsWith('-')) at += VALUE_OPTIONS.has(args[at]) ? 2 : 1;
  if (!lead[program].every((word, i) => args[at + i] === word)) return '';
  let named = '';
  const rest = args.slice(at + lead[program].length);
  for (let i = 0; i < rest.length; i++) {
    const [option, value] = rest[i].split(/=(.*)/s);
    if (option === '--from' || option === '--spec') { named = value === undefined ? rest[i + 1] || '' : value; break; }
    if (VALUE_OPTIONS.has(rest[i])) i++;
    else if (!rest[i].startsWith('-')) { named = rest[i]; break; }
  }
  return named.split(/[@=<>~![;\s]/)[0];
}

/** Whether a project's server entry starts this tool: by its program, or by its package through uvx or pipx run. */
function entryUses(entry, tool) {
  if (entry.transport !== 'stdio') return false;
  const programs = tool.commands.map(programOf);
  return unwrapped([entry.command, ...entry.args]).some((argv) => {
    if (programs.includes(programOf(argv[0]))) return true;
    const named = runnerPackage(argv);
    return !!named && pypiKey(named) === pypiKey(tool.name);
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
  const users = projects.filter((p) => p.servers.some((s) => entryUses(s, tool))).map(({ name, sessions }) => ({ name, sessions }));
  const update = packageCommand('update', runtime, id);
  const remove = packageCommand('remove', runtime, id);
  return {
    id, name: tool.name, version: tool.version, commands: tool.commands, projects: users,
    known: users.length > 0 || here.has(`${runtime}:${pypiKey(tool.name)}`),
    ...(update && remove ? { update, remove } : {}),
  };
}

/**
 * What each manager holds. -> { uv: Answer, pipx: Answer }
 * Answer: { state: 'ok', tools: [Tool] } | { state: 'missing' } (not on PATH, with evidence)
 *   | { state: 'unknown', onPath? } (not found but not sure, or `onPath` and it could not be asked).
 * Tool: { id, name, version, commands, projects: [{ name, sessions }], known, update?, remove? }, the last two the command lines.
 */
async function installedPackages() {
  const find = ctx.resolveCommands || resolveCommands;
  const found = await find(RUNTIMES, { env: ctx.env || process.env, isForeignNetworkPath: ctx.isForeignNetworkPath });
  const projects = projectsWithServers();
  const here = new Set(installedHere());
  const out = {};
  await Promise.all(RUNTIMES.map(async (runtime) => {
    const at = found.get(runtime);
    if (!at || at.state !== 'found') { out[runtime] = { state: at && at.state === 'missing' ? 'missing' : 'unknown' }; return; }
    try {
      const tools = PARSE[runtime](await run(runtime, at.resolved));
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
  const key = `${runtime}:${pypiKey(identifier)}`;
  const here = installedHere();
  if (action === 'install' && ctx.setSetting && !here.includes(key)) ctx.setSetting(INSTALLED_KEY, { installed: [...here, key].slice(-MAX_INSTALLED) });
  if (ctx.log && ctx.log.info) ctx.log.info(`[mcp-packages] ${action} of ${identifier} with ${runtime} handed to a terminal tab`);
  return { ok: true };
}

function registerIpc(ipc) {
  ipc.handle('mcp-packages-installed', () => installedPackages());
  ipc.handle('mcp-package-run', (_event, request) => runPackage(request));
}

module.exports = { init, registerIpc, installedPackages, runPackage, entryUses, INSTALLED_KEY, parseUv, parsePipx, BAD_PACKAGE, NO_WINDOW, NO_HOME, IN_WSL };
