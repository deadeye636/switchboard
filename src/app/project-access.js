'use strict';
// Cross-project MCP access: the pure core (#918, spec 51).
//
// What a session may reach in ANOTHER project is decided here and nowhere else: the one project-list rule
// (`projectList`, spec 51 O13), the grant a target keeps for a source (`readGrants`), the opaque handle a
// model names a target by (`handleOf`) and the lookup from what the model sent to one project (`resolve`).
//
// Electron-free, db-free, names no backend. The world arrives through `ctx`, so a test needs no fs and no
// database:
//   projectStates()        => Map | object  path -> { registered, hidden, autoHidden }
//   exists(path)           => boolean       the folder is there
//   isForeignNetworkFile(path) => boolean   a network path is refused before any stat (#780)
//   displayNames()         => Map | object  path -> display name
//
// A target is never a path the model composes (P2): `resolve` looks only at the rows `projectList` answers.
// Every path compare goes through `pathKey` (reflex 13); the target's owner is `settingsOwnerPath` (reflex 17),
// and nothing here assembles `project:<path>` by hand.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathKey } = require('./path-containment');
const { worktreeRootOf, settingsOwnerPath } = require('../shared/worktree-path');

const HANDLE_RE = /^p-[0-9a-f]{12}$/;

function entriesOf(source) {
  if (!source) return [];
  if (source instanceof Map) return [...source.entries()];
  if (typeof source === 'object') return Object.entries(source);
  return [];
}

function folderNameOf(p) {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || String(p || '');
}

/**
 * The one project-list rule (O13): registered, not hidden by the user, folder present, not a worktree.
 * Auto-hidden projects are INCLUDED. A path the network guard refuses counts as missing and is never stat-ed.
 * Any failure reading the register answers an empty list.
 *
 * @returns {Array<{path: string, name: string}>} sorted by name
 */
function projectList(ctx) {
  try {
    // Without the network guard nothing is listed: a missing guard must not let a share be touched.
    if (typeof ctx.isForeignNetworkFile !== 'function') return [];
    const names = new Map(entriesOf(ctx.displayNames && ctx.displayNames()));
    const rows = [];
    for (const [p, state] of entriesOf(ctx.projectStates())) {
      if (!p || !state || !state.registered || state.hidden) continue;
      // The guard comes before anything that may touch the disk, `pathKey` included.
      if (ctx.isForeignNetworkFile(p)) continue;
      // Lexical: a worktree path names a root other than itself; the main checkout names none.
      if (worktreeRootOf(p)) continue;
      if (!ctx.exists(p)) continue;
      const shown = names.get(p);
      rows.push({ path: p, name: typeof shown === 'string' && shown.trim() ? shown.trim() : folderNameOf(p) });
    }
    rows.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    return rows;
  } catch {
    return [];
  }
}

/**
 * The grants a project's blob holds: `{ read: [paths], start: [paths] }`. A malformed value grants nothing.
 *
 * @param {object|null|undefined} blob  the target's own settings blob
 */
function readGrants(blob) {
  const none = { read: [], start: [] };
  const raw = blob && typeof blob === 'object' ? blob.mcpAccess : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return none;
  // Per entry: a malformed entry is dropped, the rest of the list still grants. A relative entry is malformed,
  // because resolving it would depend on the main process's working directory.
  const list = (v) => (Array.isArray(v) ? v.filter(e => typeof e === 'string' && e.trim() && path.isAbsolute(e)) : []);
  return { read: list(raw.read), start: list(raw.start) };
}

const SECRET_FILE = 'project-handle.key';
const SECRET_BYTES = 32;

/**
 * The per-install secret the handles are keyed with (spec 51 O15). Read from `<dataDir>/project-handle.key`, created
 * once when it is missing or unusable. A secret nobody else reads, so it is not a file a CLI reads (reflex 11 does
 * not apply). Throws when it can be neither read nor made: no secret, no handles. The caller logs the throw and never
 * passes its text on (it names the data folder).
 *
 * The key is written complete into a fresh temp file (exclusive create, mode 0600 — on Windows the data folder's ACL
 * is what protects it) and then LINKED to its name, which fails if the name exists. So the name never shows a
 * half-written key, and of two processes racing on an empty folder the second takes the first one's key. An unusable
 * file is unlinked first, so the new key never inherits its permissions. Where hard links are not supported the
 * temp file is renamed instead (a race there can still leave two keys; it fails closed: old handles stop resolving).
 */
function handleSecret(dataDir, fsImpl = fs) {
  const file = path.join(dataDir, SECRET_FILE);
  const read = () => {
    try {
      const hex = String(fsImpl.readFileSync(file, 'utf8')).trim();
      return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
    } catch { return null; }
  };
  const have = read();
  if (have) return have;
  const fresh = crypto.randomBytes(SECRET_BYTES);
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fsImpl.writeFileSync(temp, fresh.toString('hex'), { flag: 'wx', mode: 0o600 });
  const place = () => {
    try {
      fsImpl.linkSync(temp, file);
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') return false;
      if (err && (err.code === 'EPERM' || err.code === 'ENOTSUP' || err.code === 'ENOSYS')) {
        fsImpl.renameSync(temp, file);
        return true;
      }
      throw err;
    }
  };
  try {
    if (place()) return fresh;
    const raced = read();
    if (raced) return raced;
    try { fsImpl.unlinkSync(file); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    if (place()) return fresh;
    const again = read();
    if (again) return again;
    throw new Error('project handle key could not be placed');
  } finally {
    try { fsImpl.unlinkSync(temp); } catch { /* renamed away, or already gone */ }
  }
}

/**
 * The opaque id a model names a project by: `p-` and 12 hex digits of an HMAC-SHA-256 over the owner's `pathKey`,
 * keyed with the per-install secret (O15), so a model cannot confirm a guessed path by hashing it itself.
 * Stable on this machine while the project stays where it is, and says nothing about the path.
 */
function handleOf(ownerPath, secret) {
  if (!secret || !secret.length) throw new Error('project handle needs the per-install secret');
  const key = pathKey(ownerPath);
  return 'p-' + crypto.createHmac('sha256', secret).update(key).digest('hex').slice(0, 12);
}

/**
 * Find the one project a `ref` (a handle or an exact name) names, among the rows `projectList` answered.
 * A name matches the display name or the folder name, case-insensitively; none or two projects is a failure.
 * A path is never a ref: nothing here compares one.
 *
 * @param {Buffer} secret  the per-install secret (`handleSecret`)
 * @returns {{ok: true, path: string, name: string, owner: string, handle: string}|{ok: false}}
 */
function resolve(ref, rows, secret) {
  const fail = { ok: false };
  const text = typeof ref === 'string' ? ref.trim() : '';
  if (!text || !Array.isArray(rows) || !secret || !secret.length) return fail;
  const found = new Map();
  const add = (row) => { found.set(pathKey(settingsOwnerPath(row.path)), row); };
  if (HANDLE_RE.test(text.toLowerCase())) {
    const want = text.toLowerCase();
    for (const row of rows) if (handleOf(settingsOwnerPath(row.path), secret) === want) add(row);
  }
  if (found.size === 0) {
    const want = text.toLowerCase();
    for (const row of rows) {
      if (String(row.name || '').toLowerCase() === want || folderNameOf(row.path).toLowerCase() === want) add(row);
    }
  }
  if (found.size !== 1) return fail;
  const row = [...found.values()][0];
  const owner = settingsOwnerPath(row.path);
  return { ok: true, path: row.path, name: row.name, owner, handle: handleOf(owner, secret) };
}

module.exports = { projectList, readGrants, handleSecret, handleOf, resolve, folderNameOf, SECRET_FILE };
