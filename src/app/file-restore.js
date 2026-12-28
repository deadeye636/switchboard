'use strict';
// Files back to their state before a turn (#924, spec 55): what will change, the restore, and its undo.
//
// The RESTORE is the CLI's: a backend whose `rpc` half declares it is asked over the session's pipe (`ctx.restoreFiles`), and
// this module names no backend and reads no format. The UNDO is the app's (owner decision, 2026-12-25): a CLI's checkpoints
// know nothing of a change made by hand, nor of what the last turn did, so the files the restore will touch are copied to
// the data folder right before it.
//
// What it holds to:
//   - A restore and an undo are good for the list that was confirmed. Both answer a token over the content of every listed
//     file; anything that moved since answers a new list instead.
//   - Copies are removed only when it is certain that they are not needed: the CLI refused and nothing changed, a newer
//     restore of the session is complete, an undo is complete, or KEEP_MS is over. A CLI that did not answer may still act, so its copies stay.
//   - A restore has a folder of its own, and its manifest is the switch: written before the CLI is asked (`started`) and again
//     when it is known what changed (`done`). No folder is renamed, so a scanner holding a copy open costs nothing.
//   - Paths come from the CLI's answer in main, never from a window. A window names a session, a prompt and a restore.
//   - Only plain files are copied and written back. A link is left alone, as the CLI leaves it.
// Electron-free and database-free; what it needs arrives through `init`.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathKey } = require('./path-containment');
const { writeBinaryFile, writeTextFile } = require('./safe-write');

const DIR_NAME = 'file-restores';
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_COPY_BYTES = 256 * 1024 * 1024; // past this no undo is promised, so nothing is restored
const EDIT_SLACK_MS = 2000;               // an edit's result is written this soon after the file itself, or sooner
const FORKS_KEPT = 50;

const NOT_KNOWN = 'That restore can no longer be undone.';
const CHANGED = 'The files changed since the list was made. This is the list as it is now.';
const UNKNOWN = 'The session has not answered, so it is not known whether the files went back. Copies of them are kept.';

let ctx = null;
const running = new Set(); // session ids with a restore or an undo under way
const forks = new Map();   // preview token -> where a fork before that prompt starts, so the transcript is read once

const now = () => (ctx.now ? ctx.now() : Date.now());
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const root = () => path.join(ctx.dataDir, DIR_NAME);
const ID = /^[0-9a-f]{32}$/;
const remove = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).then(() => true, (err) => {
  ctx.log.warn(`[file-restore] copies were not removed: ${err.code || 'failed'}`);
  return false;
});

function init(context) {
  ctx = context;
  forks.clear();
  sweep().catch((err) => ctx.log.warn(`[file-restore] old copies were not removed: ${err.code || 'failed'}`));
}

async function readManifest(restoreId) {
  if (!ID.test(String(restoreId || ''))) return null;
  const dir = path.join(root(), restoreId);
  try {
    const m = JSON.parse(await fs.promises.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    if (m && m.version === 1 && m.id === restoreId && Array.isArray(m.files)) return { dir, manifest: m };
  } catch { /* none, or not ours */ }
  return null;
}

/** Every restore on disk, the newest first. */
async function kept() {
  let names = [];
  try { names = await fs.promises.readdir(root()); } catch { return []; }
  const found = (await Promise.all(names.filter((n) => ID.test(n)).map(readManifest))).filter(Boolean);
  return found.sort((a, b) => b.manifest.at - a.manifest.at);
}
const usable = (k) => now() - k.manifest.at <= KEEP_MS && k.manifest.state !== 'undone';

// A folder whose age cannot be told is not old.
async function isOld(dir) {
  try { return now() - (await fs.promises.stat(dir)).mtimeMs > KEEP_MS; } catch { return false; }
}

/** Remove what is older than KEEP_MS, what was undone, and a folder a crash left without a manifest. */
async function sweep() {
  let names = [];
  try { names = await fs.promises.readdir(root()); } catch { return; }
  for (const name of names) {
    if (!ID.test(name)) continue;
    const dir = path.join(root(), name);
    const k = await readManifest(name);
    if (k ? usable(k) : !(await isOld(dir))) continue;
    await remove(dir);
  }
}

/** What is at a path: `{ kind: 'file', hash, size, mtimeMs, mode, bytes? }`, `{ kind: 'missing' }`, or `{ kind: 'other' }`. */
async function look(file, { keep = false, max = MAX_COPY_BYTES } = {}) {
  let st = null;
  try { st = await fs.promises.lstat(file); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { kind: 'missing' };
    throw err;
  }
  if (!st.isFile() || st.nlink > 1) return { kind: 'other' };
  if (st.size > max) throw Object.assign(new Error('too large'), { code: 'TOO_LARGE' });
  const bytes = await fs.promises.readFile(file);
  return { kind: 'file', hash: sha(bytes), size: st.size, mtimeMs: st.mtimeMs, mode: st.mode, ...(keep ? { bytes } : {}) };
}

const stateOf = (seen) => (seen.kind === 'file' ? seen.hash : seen.kind);

function shownName(file, cwd) {
  const rel = cwd ? path.relative(cwd, file) : '';
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : file;
}

/** A file error in the app's words: the raw one names a path, so it goes to the log only. */
function fileError(err, what) {
  ctx.log.warn(`[file-restore] ${what}: ${err.code || 'failed'}`);
  return err.code === 'TOO_LARGE'
    ? 'The files are too large to keep a copy of, so nothing was changed.'
    : 'A file could not be read, so nothing was changed.';
}

// The dry run and what is at each path now. -> { ok, seen: [{ path, now }], answer } | { ok: false, error }
async function listNow(sessionId, point, { keep = false } = {}) {
  const dry = await ctx.restoreFiles(sessionId, point, { dryRun: true });
  if (!dry.ok) return { ok: false, error: dry.error };
  const files = [...new Set(dry.files)];
  // A path that cannot be looked at cannot be shown or copied either, and the CLI would still write it.
  if (files.some((f) => typeof f !== 'string' || !path.isAbsolute(f))) return { ok: false, error: 'The list of files could not be read, so nothing was changed.' };
  if (files.some((f) => ctx.isForeignNetworkFile(f))) return { ok: false, error: 'One of the files is on a network share that belongs to no project here, so nothing was changed.' };
  const seen = [];
  let total = 0;
  try {
    for (const file of files) {
      const at = await look(file, { keep });
      total += at.size || 0;
      if (total > MAX_COPY_BYTES) throw Object.assign(new Error('too large'), { code: 'TOO_LARGE' });
      seen.push({ path: file, now: at });
    }
  } catch (err) { return { ok: false, error: fileError(err, 'a listed file could not be read') }; }
  return { ok: true, seen, answer: dry };
}

const tokenOf = (about, states) => sha(JSON.stringify([about, states]));
const listToken = (point, seen) => tokenOf(point, seen.map((s) => [s.path, stateOf(s.now)]));

// The list for the dialog. `changedSince`: somebody changed the file after this session's last edit of it (`null` = not known).
async function describe(sessionId, point, listed) {
  const around = await ctx.restoreContext(sessionId, point);
  const cwd = around.cwd || '';
  const editedAt = new Map();
  for (const e of around.edits || []) {
    if (!e || typeof e.path !== 'string' || !Number.isFinite(e.at)) continue;
    const file = path.resolve(cwd || '.', e.path);
    // The transcript can name any path; only one the app may touch is resolved (#780).
    if (!ctx.isForeignNetworkFile(file)) editedAt.set(pathKey(file), e.at);
  }
  const token = listToken(point, listed.seen);
  const possible = around.found === true && !around.forkBlocked;
  forks.delete(token);
  forks.set(token, { forkAt: possible ? around.forkAt : null, forkFrom: around.forkFrom || null });
  if (forks.size > FORKS_KEPT) forks.delete(forks.keys().next().value);
  return {
    ok: true,
    token,
    files: listed.seen.map(({ path: file, now: at }) => {
      const last = editedAt.get(pathKey(file));
      return {
        name: shownName(file, cwd),
        state: at.kind,
        changedSince: at.kind !== 'file' || last === undefined ? null : at.mtimeMs > last + EDIT_SLACK_MS,
      };
    }),
    insertions: listed.answer.insertions,
    deletions: listed.answer.deletions,
    skipped: listed.answer.skipped || 0,          // files the CLI says it has no good copy of
    tasks: ctx.backgroundTasks(sessionId),        // what still runs beside the conversation and may write
    conversation: { possible, reason: around.forkBlocked || (around.found ? null : 'This prompt was not found in the transcript.') },
  };
}

/** What a restore to before this prompt would change. Changes nothing. */
async function preview(sessionId, point) {
  const listed = await listNow(sessionId, point);
  return listed.ok ? describe(sessionId, point, listed) : listed;
}

// One at a time per session, and no prompt of the user's starts a turn beside it: `ctx.hold` keeps them until the end.
async function alone(sessionId, work) {
  if (running.has(sessionId)) return { ok: false, error: 'A restore is already under way in this session.' };
  running.add(sessionId);
  const release = ctx.hold(sessionId);
  try { return await work(); } finally { running.delete(sessionId); release(); }
}

const saveManifest = (dir, manifest) => {
  const res = writeTextFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), { mustExist: false });
  if (!res.ok) throw res.cause || new Error('the manifest was not written');
};

/** Copy the listed files into a folder of their own and write the manifest. Throws with nothing left behind. */
async function keepCopies(sessionId, seen) {
  const restoreId = crypto.randomBytes(16).toString('hex');
  const dir = path.join(root(), restoreId);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const files = [];
    for (const [i, { path: file, now: at }] of seen.entries()) {
      const copy = at.kind === 'file' ? `${i}.bin` : null;
      if (copy) await fs.promises.writeFile(path.join(dir, copy), at.bytes, { flag: 'wx' });
      files.push({ path: file, was: at.kind, before: stateOf(at), copy, mode: at.mode || null });
    }
    const manifest = { version: 1, id: restoreId, sessionId: String(sessionId), at: now(), state: 'started', files };
    saveManifest(dir, manifest);
    return { dir, manifest };
  } catch (err) { await remove(dir); throw err; }
}

/**
 * Put the files back to before the prompt. `token` is the preview the user confirmed.
 * -> { ok, id, restored, left, partly, forkAt, forkFrom } | { ok: false, changed: true, preview, error }
 *  | { ok: false, unknown: true, id, error } (the CLI did not answer: the copies are kept) | { ok: false, error }
 */
function restore(sessionId, point, token) {
  return alone(sessionId, async () => {
    const again = async (listed) => ({ ok: false, changed: true, error: CHANGED, preview: await describe(sessionId, point, listed) });
    const listed = await listNow(sessionId, point, { keep: true });
    if (!listed.ok) return listed;
    if (listToken(point, listed.seen) !== token) return again(listed);
    if (!listed.seen.length) return { ok: false, error: 'There is nothing to put back.' };
    let made = null;
    try { made = await keepCopies(sessionId, listed.seen); } catch (err) {
      ctx.log.warn(`[file-restore] the copies were not written: ${err.code || 'failed'}`);
      return { ok: false, error: 'The copies for an undo could not be written, so nothing was changed.' };
    }
    const { dir, manifest } = made;
    // Copying takes time, so the files are looked at once more right before they are handed over.
    const last = await listNow(sessionId, point);
    if (!last.ok || listToken(point, last.seen) !== token) {
      await remove(dir);
      return last.ok ? again(last) : last;
    }
    const done = await ctx.restoreFiles(sessionId, point, { dryRun: false });
    if (!done.ok && done.unknown) {
      ctx.log.warn(`[file-restore] session=${sessionId} restore=${manifest.id}: no answer, the copies are kept`);
      return { ok: false, unknown: true, id: manifest.id, error: UNKNOWN };
    }
    // What counts is what changed on disk, not what the CLI answered: one that failed halfway has changed files too.
    let restored = 0;
    for (const entry of manifest.files) {
      let after = 'other';
      try { after = stateOf(await look(entry.path)); } catch { after = 'unread'; }
      entry.after = after;
      if (after !== entry.before) restored += 1;
    }
    if (!restored) {
      await remove(dir);
      return { ok: false, error: done.ok ? 'No file was put back.' : done.error };
    }
    manifest.state = 'done';
    try { saveManifest(dir, manifest); } catch (err) {
      // Still `started`: the undo works from the copies, it only has to ask about every file.
      ctx.log.warn(`[file-restore] the manifest was not completed: ${err.code || 'failed'}`);
    }
    // The undo is offered for the newest one only. One the CLI never answered is not over, so it stays until it is old. After a
    // refusal nothing goes: what changed on disk may then be somebody else's write, and the earlier copies still the ones wanted.
    for (const k of done.ok ? await kept() : []) {
      if (k.manifest.sessionId === String(sessionId) && k.manifest.id !== manifest.id && k.manifest.state !== 'started') await remove(k.dir);
    }
    ctx.log.info(`[file-restore] session=${sessionId} files=${restored} of ${manifest.files.length}${done.ok ? '' : ' (the CLI reported a failure)'}`);
    return { ok: true, id: manifest.id, restored, left: manifest.files.length - restored, partly: !done.ok, ...(forks.get(token) || { forkAt: null, forkFrom: null }) };
  });
}

// The files an undo has to do with: not a link, and not one the restore is known to have left as it was.
const toUndo = (m) => m.files.filter((f) => f.was !== 'other' && !(m.state === 'done' && f.after === f.before));

/** The newest restore of this session that can still be undone, for a view that mounts later. */
async function pending(sessionId) {
  const k = (await kept()).find((x) => x.manifest.sessionId === String(sessionId) && usable(x));
  return { ok: true, restore: k ? { id: k.manifest.id, at: k.manifest.at, files: toUndo(k.manifest).length, unknown: k.manifest.state !== 'done' } : null };
}

/**
 * Put the files back to how they were right before the restore. A file that is neither as the restore left it nor as before
 * it was changed by somebody since: it is named, and overwritten only on the `token` of the list that named it.
 * -> { ok, files } | { ok: false, conflicts: [name], token } | { ok: false, error }
 */
function undo(sessionId, restoreId, { token = null } = {}) {
  return alone(sessionId, async () => {
    const k = await readManifest(restoreId);
    if (!k || !usable(k)) return { ok: false, error: NOT_KNOWN };
    if (!ctx.sessionFree(sessionId)) return { ok: false, error: 'Wait for the current turn to finish before undoing the restore.' };
    const { dir, manifest } = k;
    const cwd = ctx.cwdOf(sessionId);
    const files = toUndo(manifest);
    const state = new Map();
    try { for (const f of files) state.set(f, stateOf(await look(f.path))); } catch (err) { return { ok: false, error: fileError(err, 'a file to undo could not be read') }; }
    const conflicts = files.filter((f) => state.get(f) !== f.before && state.get(f) !== f.after);
    const current = tokenOf(restoreId, files.map((f) => [f.path, state.get(f)]));
    if (conflicts.length && token !== current) return { ok: false, conflicts: conflicts.map((f) => shownName(f.path, cwd)), token: current };
    const failed = [];
    let moved = false;
    for (const f of files) {
      try {
        const at = await look(f.path);
        if (stateOf(at) === f.before) continue;                       // as before already
        if (stateOf(at) !== state.get(f)) { moved = true; continue; } // written since the check: asked about on the next try
        if (at.kind === 'other') { failed.push(f.path); continue; }   // a link or a folder is there now: not ours to replace
        if (f.was === 'missing') { await fs.promises.unlink(f.path); continue; }
        const bytes = await fs.promises.readFile(path.join(dir, path.basename(f.copy)));
        if (sha(bytes) !== f.before) throw Object.assign(new Error('the copy is damaged'), { code: 'BAD_COPY' });
        const res = writeBinaryFile(f.path, bytes);
        if (!res.ok) throw res.cause || new Error('not written');
        if (f.mode && process.platform !== 'win32') await fs.promises.chmod(f.path, f.mode & 0o777);
      } catch (err) {
        ctx.log.warn(`[file-restore] undo: a file was not written: ${err.code || 'failed'}`);
        failed.push(f.path);
      }
    }
    if (failed.length || moved) {
      const names = failed.map((f) => shownName(f, cwd)).slice(0, 5).join(', ');
      return { ok: false, error: failed.length
        ? `${failed.length} of ${files.length} files could not be put back: ${names}. The copies are kept, so you can try again.`
        : 'A file was written while the restore was undone. The copies are kept, so you can try again.' };
    }
    ctx.log.info(`[file-restore] session=${sessionId} undone, files=${files.length}`);
    // The CLI never answered this one and may still act on it, so its copies stay for another undo.
    if (manifest.state === 'done') {
      manifest.state = 'undone';
      try { saveManifest(dir, manifest); } catch { /* the folder goes next */ }
      await remove(dir);
    }
    return { ok: true, files: files.length, kept: manifest.state === 'started' };
  });
}

const id = (v) => (typeof v === 'string' && v && v.length <= 256 ? v : null);
const REFUSED = { ok: false, error: 'That prompt cannot be restored to.' };

function registerIpc(ipc) {
  ipc.handle('file-restore-preview', (_event, sessionId, point) => (id(sessionId) && id(point) ? preview(sessionId, point) : REFUSED));
  ipc.handle('file-restore-run', (_event, sessionId, point, token) => (id(sessionId) && id(point) && id(token) ? restore(sessionId, point, token) : REFUSED));
  ipc.handle('file-restore-undo', (_event, sessionId, restoreId, token) => (id(sessionId) && id(restoreId) ? undo(sessionId, restoreId, { token: id(token) }) : REFUSED));
  ipc.handle('file-restore-pending', (_event, sessionId) => (id(sessionId) ? pending(sessionId) : { ok: true, restore: null }));
}

module.exports = { init, registerIpc, preview, restore, undo, pending, sweep, look, stateOf, sha, KEEP_MS, MAX_COPY_BYTES, DIR_NAME };
