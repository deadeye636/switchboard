'use strict';
// The folders a project names for the documentation tools although git ignores them (#974, spec 59): the project setting
// `docsFolders`, a list of project-relative folders. What a name may be is decided here, lexically, for the save (main) and
// again at every read (the worker). The stored value is never trusted.
const path = require('path');
const { networkShareOf } = require('./network-path');

const SETTING_KEY = 'docsFolders';
const MAX_FOLDERS = 20;
const MAX_NAME_CHARS = 1024;

/**
 * One entry as `{ folder }` ('/' separated), or `{ problem }`: a plain sentence. The project itself, an absolute or network
 * path, `..`, `.git` and names Windows would read as another one are refused.
 */
function normalizeFolder(entry) {
  if (typeof entry !== 'string' || entry.length > MAX_NAME_CHARS || entry.includes('\0')) return { problem: 'A documentation folder is not a folder name.' };
  const raw = entry.trim();
  const say = (why) => ({ problem: `Documentation folder "${raw}": ${why}` });
  if (networkShareOf(raw)) return say('a network path cannot be named.');
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return say('name it relative to the project folder.');
  const parts = slashed.split('/').filter((p) => p && p !== '.');
  if (!parts.length) return { problem: 'The project folder itself cannot be named: what git ignores would be read.' };
  if (parts.includes('..')) return say('it has to be inside the project.');
  if (parts.some((p) => p.toLowerCase() === '.git')) return say('the .git folder is never read.');
  if (parts.some((p) => /[. ]$/.test(p) || p.includes(':'))) return say('this is not a folder name.');
  return { folder: parts.join('/') };
}

/** One key per folder on the disk: the usual file systems of Windows and macOS ignore case. */
const folderKey = (folder) => (process.platform === 'linux' ? folder : folder.toLowerCase());

/** The entries that are names, without doubles, at most MAX_FOLDERS; `refused` counts the others. */
function normalizeFolders(list) {
  const byKey = new Map();
  let refused = 0;
  for (const entry of Array.isArray(list) ? list : []) {
    const { folder } = normalizeFolder(entry);
    if (folder && byKey.has(folderKey(folder))) continue;
    if (!folder || byKey.size >= MAX_FOLDERS) refused++;
    else byKey.set(folderKey(folder), folder);
  }
  return { folders: [...byKey.values()], refused };
}

/** Whether a resolved path below `root` leads into a `.git` folder (a short name can hide it from the lexical check). */
const inGitFolder = (root, real) => path.relative(root, real).split(path.sep).some((p) => p.toLowerCase() === '.git');

module.exports = { SETTING_KEY, MAX_FOLDERS, normalizeFolder, normalizeFolders, folderKey, inGitFolder };
