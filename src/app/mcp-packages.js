'use strict';
// Installing an MCP server from the Marketplace, and what `uv` and `pipx` hold (#977 T3, spec 38).
//
// THE COMMAND IS BUILT HERE, never taken. The settings window names a runtime and a package; `commandsFor`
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
// Electron-free and db-free: everything the world supplies arrives through `init`.

const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { resolveCommands } = require('./path-resolve');
const { commandsFor } = require('./mcp-registry');
const { closeProbeStdin, absoluteSystemShell } = require('./terminal/shell-profiles');

const TIMEOUT_MS = 10000;
const MAX_BYTES = 4 * 1024 * 1024;
const LIST_ARGS = {
  uv: ['tool', 'list', '--color', 'never'],
  pipx: ['list', '--json'],
};
const RUNTIMES = Object.keys(LIST_ARGS);

const BAD_PACKAGE = 'This package cannot be installed from here.';
const NO_WINDOW = 'The main window is not open.';
const NO_HOME = 'Your home folder cannot be reached, and the command runs there.';
const IN_WSL = 'Your terminal shell is WSL, where this would install the server for Linux. Copy the command, or choose another terminal shell.';

let ctx = {};

/**
 * @param {object} context `{ log, isForeignNetworkPath(p), terminalShellIsWsl(projectPath), openTab({ projectPath, name, command, cwd }) -> boolean }`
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
  for (const venv of Object.values(body.venvs)) {
    const main = venv && venv.metadata && venv.metadata.main_package;
    if (!main || typeof main.package !== 'string') continue;
    tools.push({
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

/**
 * What each manager holds. -> { uv: Answer, pipx: Answer }
 * Answer: { state: 'ok', tools: [{ name, version, commands }] } | { state: 'missing' } (not on PATH, with evidence)
 *   | { state: 'unknown' } (not found but not sure, or it could not be asked). Never throws.
 */
async function installedPackages() {
  const find = ctx.resolveCommands || resolveCommands;
  const found = await find(RUNTIMES, { env: ctx.env || process.env, isForeignNetworkPath: ctx.isForeignNetworkPath });
  const out = {};
  await Promise.all(RUNTIMES.map(async (runtime) => {
    const at = found.get(runtime);
    if (!at || at.state !== 'found') { out[runtime] = { state: at && at.state === 'missing' ? 'missing' : 'unknown' }; return; }
    try {
      out[runtime] = { state: 'ok', tools: PARSE[runtime](await run(runtime, at.resolved)) };
    } catch (err) {
      // The message can carry paths of the machine, so it goes to the log only.
      if (ctx.log && ctx.log.debug) ctx.log.debug(`[mcp-packages] ${runtime} could not be asked: ${(err && (err.code || err.message)) || err}`);
      out[runtime] = { state: 'unknown' };
    }
  }));
  return out;
}

/** Type the install command of one package into a terminal tab. The user was asked before. -> { ok: true } | { ok: false, reason } */
function installPackage(request) {
  const { runtime, identifier, projectPath } = request && typeof request === 'object' ? request : {};
  const line = typeof identifier === 'string' ? commandsFor('pypi', identifier).find((c) => c.runtime === runtime) : null;
  if (!line) return { ok: false, reason: BAD_PACKAGE };
  const project = typeof projectPath === 'string' && projectPath ? projectPath : null;
  // Without a project the main window picks one, and the shell goes by project: then only the start itself can say WSL
  // (`hostShellOnly` in terminal/spawn.js), and it does so in the tab.
  if (project && ctx.terminalShellIsWsl && ctx.terminalShellIsWsl(project)) return { ok: false, reason: IN_WSL };
  // A launch falls back to the project when its folder is gone, which is the one place this may not run.
  const home = ctx.home || os.homedir();
  if (!fs.existsSync(home)) return { ok: false, reason: NO_HOME };
  const opened = ctx.openTab && ctx.openTab({ projectPath: project, name: `Install ${identifier}`, command: line.install, cwd: home });
  if (!opened) return { ok: false, reason: NO_WINDOW };
  if (ctx.log && ctx.log.info) ctx.log.info(`[mcp-packages] install of ${identifier} with ${runtime} handed to a terminal tab`);
  return { ok: true };
}

function registerIpc(ipc) {
  ipc.handle('mcp-packages-installed', () => installedPackages());
  ipc.handle('mcp-package-install', (_event, request) => installPackage(request));
}

module.exports = { init, registerIpc, installedPackages, installPackage, parseUv, parsePipx, BAD_PACKAGE, NO_WINDOW, NO_HOME, IN_WSL };
