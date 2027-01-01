'use strict';
// The folders a project names for the documentation tools although git ignores them (#974, spec 59): the project setting
// `docsFolders`, a list of project-relative folders. What a name may be is decided here, lexically, for the save (main) and
// again at every read (the worker). The stored value is never trusted.
//
// The folders a user excludes from the tools (#1005, `docsExclude`, global or per project) are names of the same kind, so they
// are decided here too. They are only compared with the files listed, never opened, so no check on the disk follows.
const path = require('path');
const { networkShareOf } = require('./network-path');

const SETTING_KEY = 'docsFolders';
const EXCLUDE_KEY = 'docsExclude';
const MAX_FOLDERS = 20;
const MAX_NAME_CHARS = 1024;

/**
 * One entry as `{ folder }` ('/' separated), or `{ problem }`: a plain sentence. The project itself, an absolute or network
 * path, `..`, `.git` and names Windows would read as another one are refused. `excluded` only words the sentence.
 */
function normalizeFolder(entry, { excluded = false } = {}) {
  const what = excluded ? 'Excluded folder' : 'Documentation folder';
  if (typeof entry !== 'string' || entry.length > MAX_NAME_CHARS || entry.includes('\0')) return { problem: `${what}: this is not a folder name.` };
  const raw = entry.trim();
  const say = (why) => ({ problem: `${what} "${raw}": ${why}` });
  if (networkShareOf(raw)) return say('a network path cannot be named.');
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return say('name it relative to the project folder.');
  const parts = slashed.split('/').filter((p) => p && p !== '.');
  if (!parts.length) {
    return { problem: excluded ? 'The project folder itself cannot be excluded. Switch the documentation tools off instead.'
      : 'The project folder itself cannot be named: what git ignores would be read.' };
  }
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

/**
 * The excluded folders as a question: `has(rel)` for a project-relative file or folder, and `hits()`, how many of the names
 * left something out. A name inside another one counts with that one.
 */
function excludedFolders(list) {
  const keys = normalizeFolders(list).folders.map((f) => `${folderKey(f)}/`);
  const names = keys.filter((k) => !keys.some((other) => other !== k && k.startsWith(other)));
  const hit = new Set();
  return {
    has(rel) {
      const key = `${folderKey(rel)}/`;
      const name = names.find((n) => key.startsWith(n));
      if (name) hit.add(name);
      return !!name;
    },
    hits: () => hit.size,
  };
}

/** Whether a resolved path below `root` leads into a `.git` folder (a short name can hide it from the lexical check). */
const inGitFolder = (root, real) => path.relative(root, real).split(path.sep).some((p) => p.toLowerCase() === '.git');

module.exports = { SETTING_KEY, EXCLUDE_KEY, MAX_FOLDERS, normalizeFolder, normalizeFolders, excludedFolders, folderKey, inGitFolder };
