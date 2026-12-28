// app/check-changes.js — what applying the findings of a project check changed in the project, and taking it back (#964, spec 57).
//
// Before the session applies anything the app copies the files it may touch: those the accepted findings name and those the project's
// agents load. When its turn is over, each one is looked at again and the new state is copied as well. From the two follow the list of
// changes, the diff, the way back and the way forward again. No repository is needed, and a deleted or a new file is covered like any other.
//
// What it holds to:
//   - One folder per run under the data folder, with a manifest and one copy per content, named by its hash. Only the last run of a project
//     is kept, and none longer than KEEP_MS.
//   - A file that is neither as before nor as the check left it was changed by somebody since. It is named, and overwritten only on the
//     `token` of the answer that named it.
//   - What was noted only later, because the app was closed in the middle, may hold the user's own work (`unsure`). It is asked about too.
//   - Only plain files inside the project that no link leads to (`throughLink`), asked again right before a write.
//   - A window names a project and a row, never a path.
// Electron-free and database-free. It knows nothing of the run; src/app/check-run.js says when a change begins and ends.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isAtOrInside, pathKey } = require('./path-containment');
const { writeBinaryFile, writeTextFile } = require('./safe-write');
const { look, stateOf, sha } = require('./file-restore');
const { unifiedDiff } = require('./line-diff');

const DIR_NAME = 'check-changes';
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 4 * 1024 * 1024; // like the measuring half: past this a file is no text to load
const MAX_NAMES = 5000;                 // of one folder; past this nothing in it is called new
const GONE = 'The copies of these files are no longer there.';

let ctx = null;
const queues = new Map(); // folder -> the last work on it

/** @param {object} context `{ dataDir, log, now? }` */
function init(context) {
  ctx = context;
  queues.clear();
  sweep().catch((err) => ctx.log.warn(`[check-changes] old copies were not removed: ${err.code || 'failed'}`));
}

/** One work at a time per folder. */
function inTurn(run, work) {
  const dir = dirOf(run);
  const next = (queues.get(dir) || Promise.resolve()).then(() => work(dir));
  const settled = next.catch(() => {}).then(() => { if (queues.get(dir) === settled) queues.delete(dir); });
  queues.set(dir, settled);
  return next;
}

const now = () => (ctx.now ? ctx.now() : Date.now());
const root = () => path.join(ctx.dataDir, DIR_NAME);
const ownerKey = (owner) => sha(owner).slice(0, 32);
const dirOf = ({ owner, at }) => path.join(root(), `${ownerKey(owner)}-${Number(at)}`);
const remove = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  .catch((err) => ctx.log.warn(`[check-changes] copies were not removed: ${err.code || 'failed'}`));
const folders = async () => { try { return (await fs.promises.readdir(root())).filter((n) => /^[0-9a-f]{32}-\d+$/.test(n)); } catch { return []; } };

async function sweep() {
  for (const name of await folders()) {
    const dir = path.join(root(), name);
    let old = false;
    try { old = now() - (await fs.promises.stat(dir)).mtimeMs > KEEP_MS; } catch { /* its age cannot be told, so it is not old */ }
    if (old) await remove(dir);
  }
}

async function readManifest(dir) {
  try {
    const m = JSON.parse(await fs.promises.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    return m && m.version === 1 && Array.isArray(m.files) ? m : null;
  } catch { return null; }
}

function saveManifest(dir, manifest) {
  const res = writeTextFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), { mustExist: false });
  if (!res.ok) throw res.cause || new Error('the manifest was not written');
}

/** Does a link stand between the project and the file, or in its place? Each one is looked at, not followed: it may lead to a file that is not there. */
function throughLink(file, projectPath) {
  let at = projectPath;
  for (const part of path.relative(projectPath, file).split(path.sep)) {
    at = path.join(at, part);
    try { if (fs.lstatSync(at).isSymbolicLink()) return true; } catch (err) { return !err || err.code !== 'ENOENT'; }
  }
  return false;
}

/** The file as the disk spells it, so that a file put back does not change its name. */
function onDisk(file) {
  try {
    const real = fs.realpathSync.native(file);
    return real.toLowerCase() === file.toLowerCase() ? real : file;
  } catch { return file; }
}

/** Size and time of a file that was not copied, to tell later whether it is still the same. Null for one behind a link. */
async function stampOf(file, projectPath) {
  if (throughLink(file, projectPath)) return null;
  try { const st = await fs.promises.lstat(file); return `${st.size} ${st.mtimeMs}`; } catch { return null; }
}

/** The files among `names` this module may touch, once each, as full paths. By its spelling first: one outside is not looked at. */
function ownFiles(names, projectPath) {
  const found = new Map();
  for (const name of names) {
    const file = path.resolve(projectPath, name);
    const rel = path.relative(projectPath, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (!throughLink(file, projectPath) && isAtOrInside(file, projectPath) && !found.has(pathKey(file))) found.set(pathKey(file), onDisk(file));
  }
  return [...found.values()];
}

/** What is at a path, or null for what is no plain file of a usual size. */
async function plain(file, options) {
  try {
    const seen = await look(file, { max: MAX_FILE_BYTES, ...options });
    return seen.kind === 'other' ? null : seen;
  } catch { return null; }
}

async function copy(dir, seen) {
  if (seen.kind === 'file') await fs.promises.writeFile(path.join(dir, `${seen.hash}.bin`), seen.bytes);
}

/** The names in every folder on the way to these files, so that a file nobody named beforehand can be told to be new. */
async function namesAround(files, projectPath) {
  const names = {};
  const dirs = new Set([projectPath]);
  for (const file of files) for (let at = path.dirname(file); at !== projectPath && !dirs.has(at) && at !== path.dirname(at); at = path.dirname(at)) dirs.add(at);
  for (const dir of dirs) {
    try {
      const list = await fs.promises.readdir(dir);
      if (list.length <= MAX_NAMES) names[pathKey(dir)] = list.map((n) => n.toLowerCase());
    } catch (err) { if (err.code === 'ENOENT') names[pathKey(dir)] = []; }
  }
  return names;
}

/** Was this file not there before? Known only where one of the folders above it was listed. */
function wasNew(file, manifest) {
  for (let at = file; at !== path.dirname(at); at = path.dirname(at)) {
    const list = manifest.names[pathKey(path.dirname(at))];
    if (list) return !list.includes(path.basename(at).toLowerCase());
  }
  return false;
}

/**
 * Applying begins: copy what it may change. A second one of the same run (the first was stopped) keeps the earlier state of a file, unless
 * somebody else changed it in between. `run` is `{ owner, at }`, `named` are the files of the accepted findings, `loaded` those the
 * project's agents load. A named one that cannot be copied (behind a link, more than one name, too large) is remembered as such.
 * Throws when a copy cannot be written.
 */
const begin = (run, projectPath, { named = [], loaded = [] } = {}) => inTurn(run, async (dir) => {
  const files = ownFiles([...named, ...loaded], projectPath);
  const { mark: open } = await readManifest(dir) || {};
  await note(dir, { late: open }); // one the app was closed in the middle of
  const old = await readManifest(dir);
  const earlier = new Map((old ? old.files : []).map((f) => [pathKey(f.path), f]));
  await fs.promises.mkdir(dir, { recursive: true });
  const kept = [];
  const all = new Map([...files.map((file) => [pathKey(file), file]), ...[...earlier].map(([key, f]) => [key, f.path])]);
  for (const [key, file] of all) {
    const was = earlier.get(key);
    const seen = await plain(file, { keep: true });
    if (was && (!seen || [was.before, was.after].includes(stateOf(seen)))) { kept.push(seen && stateOf(seen) === was.before ? { ...was, unsure: false } : was); continue; }
    if (!seen) continue;
    await copy(dir, seen);
    kept.push({ path: file, before: stateOf(seen), after: null, mode: seen.mode || null });
  }
  const copied = new Set(kept.map((f) => pathKey(f.path)));
  const uncopied = [];
  for (const file of new Set(named.map((name) => path.resolve(projectPath, name)))) {
    if (!copied.has(pathKey(file))) uncopied.push({ path: file, stamp: await stampOf(file, projectPath) });
  }
  saveManifest(dir, {
    version: 1, mark: crypto.randomBytes(8).toString('hex'), projectPath, at: now(), finished: false, files: kept, uncopied, lost: old ? old.lost : [],
    names: await namesAround(files, projectPath), // as it is now: a file the user made since an earlier applying is not new
  });
  for (const name of await folders()) {
    const other = path.join(root(), name);
    if (name.startsWith(ownerKey(run.owner)) && other !== dir) await remove(other);
  }
  await sweep();
});

/**
 * Applying is over: note what each file became. `loaded` are the files the project's agents load now, `named` the ones the session says it
 * changed. A named one that was not copied and is not new is listed without a way back. `unsent`: the session never got the prompt.
 * `late`: the `mark` of an applying nobody noted when it ended. What is there now may be the user's own, so each change is `unsure`, and a
 * file nobody named beforehand is not taken for the session's.
 */
const finish = (run, options) => inTurn(run, (dir) => note(dir, options || {}));

async function note(dir, { loaded = [], named = [], unsent = false, late = null }) {
  const manifest = await readManifest(dir);
  if (!manifest || manifest.finished || (late && manifest.mark !== late)) return;
  const { projectPath } = manifest;
  const known = new Set(manifest.files.map((f) => pathKey(f.path)));
  const extra = late ? [] : ownFiles([...named, ...loaded], projectPath).filter((f) => !known.has(pathKey(f)));
  const says = new Set(ownFiles(named, projectPath).map(pathKey));
  const lost = new Set(manifest.lost);
  const files = [];
  for (const f of [...manifest.files, ...extra.filter((file) => wasNew(file, manifest)).map((file) => ({ path: file, before: 'missing', after: null, mode: null }))]) {
    const seen = await plain(f.path, { keep: true });
    if (!seen) { lost.add(f.path); continue; } // a link or a folder stands there now
    if (stateOf(seen) === f.before) continue;
    await copy(dir, seen);
    files.push({ ...f, after: stateOf(seen), ...(late ? { unsure: true } : {}) });
  }
  for (const f of unsent ? [] : manifest.uncopied) if (!f.stamp || f.stamp !== await stampOf(f.path, projectPath)) lost.add(f.path);
  for (const file of extra) if (says.has(pathKey(file)) && !wasNew(file, manifest)) lost.add(file);
  if (!files.length && !lost.size) { await remove(dir); return; }
  saveManifest(dir, { ...manifest, finished: true, files, lost: [...lost] });
  const needed = new Set(files.flatMap((f) => [`${f.before}.bin`, `${f.after}.bin`]));
  for (const name of await fs.promises.readdir(dir)) if (/^[0-9a-f]{64}\.bin$/.test(name) && !needed.has(name)) await remove(path.join(dir, name));
}

const nameOf = (file, projectPath) => path.relative(projectPath, file).replace(/\\/g, '/');
// Names the change as well as the file, so that what a page holds from an earlier state finds nothing.
const idOf = (f) => sha(JSON.stringify([f.path, f.before, f.after])).slice(0, 16);

/**
 * `{ finished, mark, files: [{ id, name, kind, state }], lost: [name] }`, or null when nothing is known. `state`: `applied`, `back`,
 * `edited` since, or `unsure` whose change it is.
 */
const list = (run) => inTurn(run, async (dir) => {
  const manifest = await readManifest(dir);
  if (!manifest) return null;
  const { mark } = manifest;
  if (!manifest.finished) return { finished: false, mark, files: [], lost: [] };
  const files = [];
  for (const f of manifest.files) {
    const seen = await plain(f.path);
    const at = seen ? stateOf(seen) : 'other';
    files.push({
      id: idOf(f), name: nameOf(f.path, manifest.projectPath), kind: f.before === 'missing' ? 'new' : f.after === 'missing' ? 'deleted' : 'changed',
      state: at === f.after ? (f.unsure ? 'unsure' : 'applied') : at === f.before ? 'back' : 'edited',
    });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { finished: true, mark, files, lost: manifest.lost.map((f) => nameOf(f, manifest.projectPath)) };
});

/** The run is discarded, and with it the way back. */
const drop = (run) => inTurn(run, remove);

async function bytesOf(dir, state) {
  if (state === 'missing') return null;
  const bytes = await fs.promises.readFile(path.join(dir, `${state}.bin`));
  if (sha(bytes) !== state) throw Object.assign(new Error('the copy is damaged'), { code: 'BAD_COPY' });
  return bytes;
}

/** What the check changed in one file: `{ ok, text }` as a unified diff, `{ ok, note }`, or `{ ok: false, reason }`. */
const diff = (run, id) => inTurn(run, async (dir) => {
  const manifest = await readManifest(dir);
  const f = manifest && manifest.finished && manifest.files.find((x) => idOf(x) === id);
  if (!f) return { ok: false, reason: GONE };
  let pair = null;
  try { pair = await Promise.all([bytesOf(dir, f.before), bytesOf(dir, f.after)]); } catch { return { ok: false, reason: GONE }; }
  if (pair.some((bytes) => bytes && bytes.includes(0))) return { ok: true, note: 'This is not a text file.' };
  const text = unifiedDiff(...pair.map((bytes) => (bytes ? bytes.toString('utf8') : '')));
  return text ? { ok: true, text } : { ok: true, note: 'Only line endings changed, or the file is empty.' };
});

/**
 * Put files back to before the check (`back`), or forward again. `ids` null means all of them.
 * -> { ok, files } | { ok: false, conflicts: [name], token } | { ok: false, reason }
 */
const take = (run, { ids = null, back = true, token = null } = {}) => inTurn(run, async (dir) => {
  const manifest = await readManifest(dir);
  if (!manifest || !manifest.finished) return { ok: false, reason: GONE };
  const { projectPath } = manifest;
  const files = manifest.files.filter((f) => ids === null || (Array.isArray(ids) && ids.includes(idOf(f))));
  if (!files.length) return { ok: false, reason: GONE };
  const at = new Map();
  for (const f of files) { const seen = await plain(f.path); at.set(f, seen ? stateOf(seen) : 'other'); }
  const conflicts = files.filter((f) => ![f.before, f.after].includes(at.get(f)) || (back && f.unsure && at.get(f) === f.after));
  const current = sha(JSON.stringify([back, files.map((f) => [f.path, at.get(f)])]));
  if (conflicts.length && token !== current) return { ok: false, conflicts: conflicts.map((f) => nameOf(f.path, projectPath)), token: current };
  const failed = [];
  for (const f of files) {
    const to = back ? f.before : f.after;
    if (at.get(f) === to) continue;
    try {
      const bytes = await bytesOf(dir, to);
      const seen = await plain(f.path);
      // Written since the look above, a link or a folder in its place, or a link on the way there: not ours to replace.
      if (!seen || stateOf(seen) !== at.get(f) || throughLink(f.path, projectPath) || !isAtOrInside(f.path, projectPath)) throw new Error('moved');
      if (bytes === null) { await fs.promises.unlink(f.path); continue; }
      const res = writeBinaryFile(f.path, bytes);
      if (!res.ok) throw res.cause || new Error('not written');
      if (f.mode && process.platform !== 'win32') await fs.promises.chmod(f.path, f.mode & 0o777);
    } catch (err) {
      ctx.log.warn(`[check-changes] a file was not put back: ${err.code || err.message}`);
      failed.push(nameOf(f.path, projectPath));
    }
  }
  if (failed.length) return { ok: false, reason: `Not written: ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ` and ${failed.length - 5} more` : ''}. The copies are kept, so you can try again.` };
  ctx.log.info(`[check-changes] ${files.length} file(s) put ${back ? 'back' : 'forward'}`);
  return { ok: true, files: files.length };
});

module.exports = { init, begin, finish, list, diff, take, drop, throughLink, sweep, KEEP_MS, DIR_NAME };
