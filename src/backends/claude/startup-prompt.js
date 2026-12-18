// backends/claude/startup-prompt.js — will terminal Claude stop at a question before it starts (#935)?
//
// Measured on Claude Code 2.1.352 (docs/backend-formats.md, "Claude: an untrusted --add-dir"): `--add-dir <dir>` for
// a folder the login has not trusted shows "Adding a new directory: <dir> … Is this a directory you created or one you
// trust?" with "No, start without it" / "Yes, add it" before anything else. It fires no hook (not even SessionStart)
// and no OSC 9, so the tab would say Running while the CLI waits. It asks again on every launch, a resume included
// (the answer holds for that session), and not for a folder under a trusted one. `claude -p` does not ask: it starts
// with the directory, so claude-native does not declare this.
//
// No variable or flag lets a launch answer the question (the binary has none), and trusting the folder in the CLI's
// config would be trusting it on the user's behalf, which the owner ruled out (#935). So the app only TELLS: the
// spawn path asks this hook and reports the session as waiting for the user's answer.
//
// Which folders the CLI trusts is `describeProjectTrust`'s rule (`./config.js`, #627): the folder, a parent of it, or
// its repository's root. The config is read asynchronously, once per change; the rule itself resolves real paths.
'use strict';

const fs = require('fs');
const path = require('path');
const { getProjectTrust } = require('./config');
const { configPathFor } = require('./session-owner');

const CONFIG_MAX_BYTES = 32 * 1024 * 1024;
const configCache = new Map(); // configPath -> { mtimeMs, size, cfg }

async function readConfig(configPath) {
  const stat = await fs.promises.stat(configPath);
  if (stat.size > CONFIG_MAX_BYTES) return null;
  const hit = configCache.get(configPath);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.cfg;
  const cfg = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  configCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, cfg });
  return cfg;
}

/** The extra directories a launch passes, split the way `buildLaunch` splits them. */
function addDirsOf(options) {
  return String((options && options.addDirs) || '').split(',').map((d) => d.trim()).filter(Boolean);
}

/**
 * The descriptor hook (`startupPrompt({ options, env, cwd })`, consumed by `app/terminal/spawn.js` after a terminal
 * spawn): `{ promptKind, folders }` when the CLI will ask before it starts, null when it will not or when that cannot
 * be told (no config, an unreadable one). `promptKind` is the binding vocabulary of `shared/attention-source.js`.
 */
async function startupPrompt({ options, env, cwd } = {}) {
  // Measured on Windows only, and off Windows the trust rule has no parents (`describeProjectTrust`): a folder under a
  // trusted one would be reported as waiting while the CLI runs. Silence is the safe wrong answer, so say nothing.
  if (process.platform !== 'win32') return null;
  // A relative folder is the CLI's relative to the session's directory, not to this process.
  const dirs = addDirsOf(options).map((d) => (cwd ? path.resolve(cwd, d) : d));
  if (!dirs.length) return null;
  // The trust rule resolves real paths synchronously; on a network path that is an SMB connection on the main thread
  // (#780). Such a launch is not judged at all.
  if (dirs.some((d) => /^[\\/]{2}/.test(d))) return null;
  let cfg = null;
  const configPath = configPathFor(env);
  try { cfg = await readConfig(configPath); } catch { cfg = null; }
  if (!cfg) return null;
  let trust;
  try { trust = getProjectTrust(dirs, configPath, cfg); } catch { return null; }
  const untrusted = dirs.filter((d) => trust.get(d) !== true);
  return untrusted.length ? { promptKind: 'select', folders: untrusted } : null;
}

module.exports = { startupPrompt, addDirsOf };
