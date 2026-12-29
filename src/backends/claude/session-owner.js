// backends/claude/session-owner.js — does a Claude session belong to another account than the one logged in (#927)?
//
// Measured on Claude Code 2.1.340 and 2.1.352 (docs/backend-formats.md, "Claude: a session of another account"):
//   - A transcript records its owner as `{"type":"session-owner","accountUuid":…,"organizationUuid":…}`, written again
//     at every turn, so the LAST such line is the current owner. A session copied to another account gets a new one.
//   - The logged-in account is `oauthAccount.accountUuid` / `organizationUuid` in Claude's main config
//     (`claudeConfigPath()`, which follows an isolated home).
//   - Resuming, or forking (`--fork-session`), a session whose owner differs stops an interactive Claude at a dialog
//     ("This session belongs to another account": exit, change login, copy and continue) that fires no hook and no
//     OSC 9, so the tab cannot tell anyone. `claude -p` continues today; 2.1.341 rolls out a stop there too.
//   - `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` skips the dialog in both modes on both versions. `--allow-account-switch`
//     does not: the terminal shows the dialog anyway on 2.1.352, and 2.1.340 exits on it as an unknown option.
//
// So the app asks before the launch (`app/terminal/spawn.js`) and launches with the variable once the user chose.
// Everything here is asynchronous and bounded: it runs on the launch path (`.claude/rules/backends-sessions.md`).
'use strict';

const fs = require('fs');
const path = require('path');
const { claudeConfigPath } = require('./config');

// The owner is looked for backwards from the end, a chunk at a time, up to SCAN_MAX_BYTES: a turn can be megabytes
// long (an image, a large tool result), and the first owner line of the file may be out of date.
const CHUNK_BYTES = 256 * 1024;
const SCAN_MAX_BYTES = 8 * 1024 * 1024;
const CONFIG_MAX_BYTES = 32 * 1024 * 1024;

function ownerOf(entry) {
  if (!entry || entry.type !== 'session-owner') return null;
  const accountUuid = typeof entry.accountUuid === 'string' && entry.accountUuid ? entry.accountUuid : null;
  const organizationUuid = typeof entry.organizationUuid === 'string' && entry.organizationUuid ? entry.organizationUuid : null;
  return accountUuid || organizationUuid ? { accountUuid, organizationUuid } : null;
}

/** The last `session-owner` in `text`, or null. Only lines that name the type are parsed. */
function lastOwnerIn(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"session-owner"')) continue;
    let entry = null;
    try { entry = JSON.parse(lines[i]); } catch { continue; }   // a half-written last line, or a cut first one
    const owner = ownerOf(entry);
    if (owner) return owner;
  }
  return null;
}

/**
 * The session's owner: the LAST owner line, read backwards from the end in chunks (only whole lines are judged; a
 * line cut by a chunk boundary is completed by the next chunk). Null when none is found within SCAN_MAX_BYTES, when
 * the transcript names none, or when it cannot be read — then nobody is asked and the launch goes ahead as before.
 */
async function readSessionOwner(file) {
  if (!file) return null;
  let fh = null;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    let end = size;
    let carry = Buffer.alloc(0);   // the start of a line whose beginning lies in the next chunk back
    while (end > 0 && size - end < SCAN_MAX_BYTES) {
      const start = Math.max(0, end - CHUNK_BYTES);
      const buf = Buffer.allocUnsafe(end - start);
      const { bytesRead } = await fh.read(buf, 0, end - start, start);
      const joined = Buffer.concat([buf.subarray(0, bytesRead), carry]);
      end = start;
      if (start === 0) return lastOwnerIn(joined.toString('utf8'));
      // Everything after the first newline is whole lines; before it, a line that began in an older chunk.
      const nl = joined.indexOf(0x0A);
      if (nl === -1) { carry = joined; continue; }   // one line longer than the chunk: keep all of it
      const found = lastOwnerIn(joined.subarray(nl + 1).toString('utf8'));
      if (found) return found;
      carry = joined.subarray(0, nl);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** Where the login of a launch with this environment is kept: `CLAUDE_CONFIG_DIR` names the home, else the app's. */
function configPathFor(env) {
  const dir = env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim();
  return dir ? path.join(dir, '.claude.json') : claudeConfigPath();
}

// The main config is read and parsed again only when it changed: a resume asks on every launch, and a restore of
// several sessions at start asks once per session.
const accountCache = new Map(); // configPath -> { mtimeMs, size, account }

/** The logged-in account, or null: no OAuth login (an API key), no config, or one too large to read here. */
async function readCurrentAccount(configPath = claudeConfigPath()) {
  try {
    const stat = await fs.promises.stat(configPath);
    if (stat.size > CONFIG_MAX_BYTES) return null;
    const hit = accountCache.get(configPath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.account;
    const cfg = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
    const acct = cfg && cfg.oauthAccount;
    const accountUuid = acct && typeof acct.accountUuid === 'string' && acct.accountUuid ? acct.accountUuid : null;
    const organizationUuid = acct && typeof acct.organizationUuid === 'string' && acct.organizationUuid ? acct.organizationUuid : null;
    const account = accountUuid ? { accountUuid, organizationUuid } : null;
    accountCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, account });
    return account;
  } catch {
    return null;
  }
}

/**
 * The descriptor hook (`resumeAccount`, consumed by `app/terminal/spawn.js`). `check({ file, env })` answers
 * `{ foreign: true }` when the session's owner is another account or organization than the login, `{ foreign: false }`
 * when they match, and null when either side cannot be told — then the launch goes ahead as before. `launchEnv` is
 * what a launch the user chose to go ahead with carries.
 */
const resumeAccount = {
  async check({ file, configPath, env } = {}) {
    const [owner, current] = await Promise.all([readSessionOwner(file), readCurrentAccount(configPath || configPathFor(env))]);
    if (!owner || !current) return null;
    const otherAccount = !!owner.accountUuid && owner.accountUuid !== current.accountUuid;
    const otherOrg = !!owner.organizationUuid && !!current.organizationUuid && owner.organizationUuid !== current.organizationUuid;
    return { foreign: otherAccount || otherOrg };
  },
  launchEnv: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' },
};

module.exports = { resumeAccount, readSessionOwner, readCurrentAccount, lastOwnerIn, configPathFor, SCAN_MAX_BYTES };
