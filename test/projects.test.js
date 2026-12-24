'use strict';
// projects.js — the project-management logic that lived in main.js and could therefore not be tested
// (#170). These are its first tests. Nothing here mocks the logic; it runs the real module against a
// fake context — an in-memory settings blob, an in-memory db, and a real temp store on disk.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const projects = require('../src/projects/projects');
const backends = require('../src/backends');
// The same canonical key production uses, so a fake that stands in for a spelling-folding read folds
// the spellings it folds (#579) — see getCachedByProjectPath below.
const { pathKey } = require('../src/app/path-containment');
// The one comment stripper (CLAUDE.md reflex 14), for the two source checks at the end of this file.
const { stripComments } = require('./helpers/strip-comments');
const { encodeProjectPath } = require('../src/session/encode-project-path');

// A context in the shape main.js hands over. Everything is observable: what was written, what was
// refreshed, what was deleted.
function makeCtx({ autoHideDays = 0, global: initialGlobal = {} } = {}) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-store-'));
  const settings = new Map([['global', { autoHideDays, ...initialGlobal }]]);
  const autoHidden = new Set();
  // ONE store, because there is one table: project_meta holds the favourite, the auto-hide timer AND the
  // register (#167). Two maps here would let a test pass while the real code read a column the other map
  // had written — the fake would be lying about the shape of the thing it stands in for.
  const states = new Map();        // projectPath -> the project_meta row
  // What the scan SAW in the stores: projectPath -> newest session. A Set would have been a lie by
  // omission — without the timestamp, a new session in a removed project cannot be told from an old one,
  // and "removed" silently becomes "banned for good".
  const storePaths = new Map();
  const folderMeta = new Map();    // folder -> { projectPath } — a project can own several (legacy encodings)
  const calls = {
    refreshed: [], deletedFolders: [], notified: 0, favorites: new Map(),
    deletedSessions: [], deletedSearchSessions: [], prunedProjects: [],
  };
  let adminRows = [];
  let cachedRows = [];             // session_cache rows for the project being remapped (#171)

  const ctx = {
    PROJECTS_DIR: store,
    activeSessions: new Map(),
    log: { info() {}, warn() {}, error() {} },
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    // The REAL registry: remap and trust are backend business (#171), and a fake one would only prove
    // that the fake works.
    backends,
    db: {
      // EVERY spelling of the directory, the way session-store.js does it (#245) — a row records the cwd
      // its CLI wrote, so an exact match is only ever part of a project. An exact-match fake here makes
      // any cache-purge test pass for the wrong reason: the production read folds and the fake does not,
      // so a test about a mismatched spelling would be asserting about a project with no rows at all.
      getCachedByProjectPath: (p) => cachedRows.filter(r => pathKey(r.projectPath) === pathKey(p)),
      getBackendsByProjectPath: () => new Map(),
      // Discovery reads the rows straight (one pass), not through buildProjectsAdmin — that one also
      // readdirs the store and stats every project, on every sidebar render.
      getAllCached: () => cachedRows.map(r => ({ ...r })),
      getAllFolderMeta: () => folderMeta,
      getSetting: (k) => settings.get(k),
      setSetting: (k, v) => settings.set(k, v),
      deleteSetting: (k) => settings.delete(k),
      deleteCachedFolder: (folder, scope) => calls.deletedFolders.push({ folder, scope }),
      // The row really goes, so a later getCachedByProjectPath tells the truth — the prune decides on it.
      deleteCachedSession: (sid) => {
        calls.deletedSessions.push(sid);
        cachedRows = cachedRows.filter(r => r.sessionId !== sid);
      },
      deleteSearchSession: (sid) => calls.deletedSearchSessions.push(sid),
      deleteChangesStateForSession: (sid) => (calls.deletedChangesState = calls.deletedChangesState || []).push(sid),
      getProjectMeta: (p) => states.get(p) || null,
      setProjectAutoHidden: (p, on) => {
        if (on) autoHidden.add(p); else autoHidden.delete(p);
        states.set(p, { ...(states.get(p) || {}), autoHidden: on ? 1 : 0 });
      },
      resetProjectAutoHide: (p) => {
        autoHidden.delete(p);
        states.set(p, { ...(states.get(p) || {}), autoHidden: 0, autoHideResetAt: new Date().toISOString() });
      },
      getAutoHiddenProjects: () => autoHidden,
      // Only the keys given are written — "not mentioned" is not "set to null", or registering a project
      // would wipe its favourite.
      setProjectState: (p, patch) => {
        const next = { ...(states.get(p) || {}), ...patch };
        states.set(p, next);
        if (next.autoHidden) autoHidden.add(p); else autoHidden.delete(p);
      },
      getProjectStates: () => new Map(states),
      getProjectTombstones: () => {
        const out = new Map();
        for (const [p, s] of states) if (s.removedAt) out.set(p, s.removedAt);
        return out;
      },
      renameProjectRefs: () => {},
      // This is what the prune calls — it takes the project's tags, handoffs and favourites with it.
      // EXACT-match on purpose: `db/project-refs.js` is a `DELETE ... WHERE projectPath = ?` and a fake
      // that folded spellings would answer for the caller instead of showing what the caller asked for.
      // That is what makes a mismatched-spelling prune test able to see anything (#579).
      deleteProjectRefs: (p) => { calls.prunedProjects.push(p); states.delete(p); autoHidden.delete(p); },
      // Records like the real cache_meta store so production writes (remap re-point, admin derive) are
      // observable — folder -> { folder, projectPath }, matching getAllFolderMeta's shape.
      setFolderMeta: (folder, projectPath) => { folderMeta.set(folder, { folder, projectPath }); },
      toggleProjectFavorite: (p) => {
        const next = !calls.favorites.get(p);
        calls.favorites.set(p, next);
        return next;
      },
    },
    cache: {
      refreshFolder: (folder) => calls.refreshed.push(folder),
      buildProjectsFromCache: () => adminRows.map(r => ({ projectPath: r.projectPath })),
      buildProjectsAdmin: () => adminRows,
      // The real rule (session-cache.js): no activity at all is stale BY DEFINITION.
      shouldAutoHide: (effMs, now, days) => (now - effMs) > days * 86400000,
      claudeStoreScope: () => ({ except: ['codex', 'hermes', 'pi'] }),
      notifyRendererProjectsChanged: () => { calls.notified++; },
      getStoreProjectPaths: () => storePaths,
    },
  };

  // Point Claude's store roots at this test's store, exactly as main.js does with setRoots([PROJECTS_DIR])
  // at startup (#211): the Projects admin now asks the backend to reconstruct a transcript path
  // (transcriptPathFor) over its own roots instead of being handed PROJECTS_DIR, so the roots must match.
  const claudeRootsBefore = backends.get('claude')._roots();
  backends.get('claude').setRoots([store]);

  projects.init(ctx);
  projects._resetAutoHideThrottle();
  return {
    ctx, store, calls, autoHidden, states,
    settings: () => settings.get('global'),
    setAdminRows: (rows) => { adminRows = rows; },
    setCachedRows: (rows) => { cachedRows = rows; },
    setFolderMeta: (folder, projectPath) => { folderMeta.set(folder, { folder, projectPath }); },
    // `[path, newestSessionIso, sessionStartedIso]` triples — the shape the real scan-state map holds
    // since #575 — or a bare path when neither time matters to the test. The START is what the tombstone
    // is judged on; the recency is only the sighting, so a pair leaves the start null on purpose.
    setStorePaths: (paths) => {
      storePaths.clear();
      for (const p of paths) {
        if (Array.isArray(p)) storePaths.set(p[0], { newestAt: p[1] || null, startedAt: p[2] || null });
        else storePaths.set(p, { newestAt: null, startedAt: null });
      }
    },
    state: (p) => states.get(p) || null,
    cleanup: () => {
      backends.get('claude').setRoots(claudeRootsBefore);
      fs.rmSync(store, { recursive: true, force: true });
    },
  };
}

// --- add / remove / unhide -------------------------------------------------------------------------

test('addProject puts the project ON THE LIST — and forges no session to do it', () => {
  const t = makeCtx();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  try {
    const res = projects.addProject(dir);
    assert.strictEqual(res.ok, true);

    const state = t.state(dir);
    assert.strictEqual(state.registered, 1, 'it is on the register — that is what makes it exist (#167)');
    assert.ok(state.registeredAt, 'and when');

    // It used to create the store folder and write a FAKE transcript into it ("New project", a session
    // that never happened), because a project the app could not DERIVE from a transcript could not exist.
    assert.strictEqual(fs.existsSync(path.join(t.store, encodeProjectPath(dir))), false,
      'no store folder is conjured up');
  } finally { t.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('addProject refuses a file, and brings back a project that was removed', () => {
  const t = makeCtx();
  const file = path.join(t.store, 'not-a-dir.txt');
  fs.writeFileSync(file, 'x');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  try {
    assert.match(projects.addProject(file).error, /not a directory/i);

    projects.addProject(dir);
    projects.removeProject(dir);
    assert.strictEqual(t.state(dir).registered, 0);
    assert.ok(t.state(dir).removedAt, 'a tombstone');

    // Adding it again is an explicit act: it goes back on the list, VISIBLE, and the tombstone is buried
    // — otherwise the old sessions on disk would be ignored forever and the project would stay empty.
    projects.addProject(dir);
    assert.strictEqual(t.state(dir).registered, 1);
    assert.strictEqual(t.state(dir).hidden, 0);
    assert.strictEqual(t.state(dir).removedAt, null, 'the tombstone is buried');
  } finally { t.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// #675: the Add Project dialog writes the new project's name and tags and opens its settings with the path
// `addProject` answers — every one of those is keyed on a path string. So the answer is the spelling the
// register row is filed under, and a re-add typed with another spelling of the same directory must name
// the row that already exists rather than echo the input back. The mismatch is a trailing separator,
// which folds on every platform (see the #579 test below).
test('#675: addProject answers with the REGISTERED spelling, not the one it was given', () => {
  const t = makeCtx();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  try {
    const first = projects.addProject(dir);
    assert.strictEqual(first.projectPath, dir, 'a first add answers with the row it just wrote');

    const again = projects.addProject(dir + path.sep);
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.projectPath, dir,
      'a second spelling of a registered directory answers with the registered one');
    assert.strictEqual(t.state(dir + path.sep), null, 'and no second register row was opened for it');
  } finally { t.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hide keeps the project on the list; remove takes it off and tombstones it', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\a');
    // Two backends in the same project. "Remove from Switchboard" must clear BOTH — a removal that leaves
    // the Codex rows in the cache, the search index and the stats has removed a sidebar row, not a project.
    t.setCachedRows([
      { sessionId: 'c1', folder: encodeProjectPath('D:\\a'), projectPath: 'D:\\a', backendId: 'claude' },
      { sessionId: 'x1', folder: encodeProjectPath('D:\\a'), projectPath: 'D:\\a', backendId: 'codex' },
    ]);

    projects.hideProject('D:\\a');
    assert.strictEqual(t.state('D:\\a').registered, 1, 'hiding does not remove it');
    assert.strictEqual(t.state('D:\\a').hidden, 1);
    assert.deepStrictEqual(t.calls.deletedFolders, [], 'and it does not purge anything — unhide must be instant');

    projects.removeProject('D:\\a');
    assert.strictEqual(t.state('D:\\a').registered, 0, 'removing takes it off the list');
    assert.ok(t.state('D:\\a').removedAt, 'and remembers when, or the next scan would put it straight back');
    assert.strictEqual(t.state('D:\\a').hidden, 0,
      'the hide flag goes: it qualifies a LISTED project, and this one is not on the list any more');

    // EVERY backend's rows, and ROW BY ROW. Not by folder: a store folder is keyed on the cwd a session
    // started from, so since #157 it can hold rows of other projects, and clearing by folder would drop
    // those while their transcripts sat on disk. And not Claude-only: a removal that leaves the Codex rows
    // behind has removed a sidebar row, not a project — search would still find them.
    assert.deepStrictEqual(t.calls.deletedSessions, ['c1', 'x1']);
    assert.deepStrictEqual(t.calls.deletedSearchSessions, ['c1', 'x1']);
    assert.deepStrictEqual(t.calls.deletedFolders, [], 'and no folder-wide delete anywhere');
  } finally { t.cleanup(); }
});

test('unhideProject clears BOTH hide flags, or the next pass hides it straight back', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\a');
    projects.hideProject('D:\\a');
    t.autoHidden.add('D:\\a');

    projects.unhideProject('D:\\a');

    assert.strictEqual(t.state('D:\\a').hidden, 0);
    assert.strictEqual(t.autoHidden.has('D:\\a'), false, 'the auto flag too (#57)');
    assert.ok(t.state('D:\\a').autoHideResetAt, 'and the grace timer restarts');
    assert.deepStrictEqual(t.calls.refreshed, [encodeProjectPath('D:\\a')], 're-indexed so it reappears');
  } finally { t.cleanup(); }
});

test('getHiddenProjects lists what is on the list but unseen, and says which one staleness did', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\manual');
    projects.ensureProjectAdded('D:\\auto');
    projects.ensureProjectAdded('D:\\shown');
    projects.hideProject('D:\\manual');
    t.ctx.db.setProjectAutoHidden('D:\\auto', 1);

    assert.deepStrictEqual(projects.getHiddenProjects(), [
      { path: 'D:\\manual', autoHidden: false },
      { path: 'D:\\auto', autoHidden: true },
    ], 'a shown project is not in the hidden list, and a removed one is not either');
  } finally { t.cleanup(); }
});

// --- the register ----------------------------------------------------------------------------------

test('ensureProjectAdded registers, is idempotent, and restarts the auto-hide grace timer', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\x');
    const first = t.state('D:\\x').registeredAt;
    projects.ensureProjectAdded('D:\\x');

    assert.strictEqual(t.state('D:\\x').registered, 1);
    assert.ok(first, 'registered once, with a timestamp');
    // #57: a just-added project must not be auto-hidden on the very next pass for being "stale".
    assert.ok(t.state('D:\\x').autoHideResetAt);
  } finally { t.cleanup(); }
});

test('switching to manual mode changes WHO writes to the list, not the list', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\a');
    projects.ensureProjectAdded('D:\\b');

    projects.setProjectAutoAdd(false);
    assert.strictEqual(t.settings().projectAutoAdd, false);
    // It used to SNAPSHOT the visible projects into an allowlist, because manual mode was a filter over a
    // derivation and without the snapshot the sidebar went blank. The list is the list now.
    assert.strictEqual(t.settings().addedProjects, undefined, 'no allowlist is frozen any more');
    assert.strictEqual(t.state('D:\\a').registered, 1, 'and nothing falls off the list');
    assert.strictEqual(t.state('D:\\b').registered, 1);

    projects.setProjectAutoAdd(true);
    assert.strictEqual(t.settings().projectAutoAdd, true);
  } finally { t.cleanup(); }
});

test('discovery registers a project it finds a session in — in auto mode only', () => {
  const t = makeCtx();
  try {
    t.setCachedRows([{ sessionId: 's1', projectPath: 'D:\\found', modified: '2026-07-01T00:00:00.000Z' }]);

    // Manual mode: nobody but the user writes to the list.
    projects.setProjectAutoAdd(false);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\found'), null, 'manual mode: discovery may not add it');

    projects.setProjectAutoAdd(true);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\found').registered, 1, 'auto mode: it goes on the list');
  } finally { t.cleanup(); }
});

test('discovery does NOT resurrect a removed project from the sessions it left behind', () => {
  // The whole reason "remove" was never implemented: the transcripts stay on disk, so the very next scan
  // would find them and put the project straight back. Only a session that STARTED after the removal
  // counts (#575) — a row's `modified` is a recency and says nothing about when its session began.
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\gone');
    projects.removeProject('D:\\gone');
    const removedAt = t.state('D:\\gone').removedAt;

    const older = new Date(new Date(removedAt).getTime() - 60_000).toISOString();
    t.setCachedRows([{ sessionId: 'o1', projectPath: 'D:\\gone', modified: older, startedAt: older }]);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\gone').registered, 0, 'the old sessions do not bring it back');

    const newer = new Date(new Date(removedAt).getTime() + 60_000).toISOString();
    t.setCachedRows([{ sessionId: 'o1', projectPath: 'D:\\gone', modified: newer, startedAt: older }]);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\gone').registered, 0,
      'and one of them writing another line is still one of them — the recency moved, the start did not');

    t.setCachedRows([{ sessionId: 'n1', projectPath: 'D:\\gone', modified: newer, startedAt: newer }]);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\gone').registered, 1, 'a session that BEGAN after it does');
    assert.strictEqual(t.state('D:\\gone').removedAt, null, 'and the tombstone is buried');
  } finally { t.cleanup(); }
});

test('a NEW session in a removed project brings it back — the scan sees it, the cache never would', () => {
  // The bug this test exists for: a removed project is deliberately not indexed, so a new session in it
  // produces NO cached row. Discovery that only looks at the cache therefore never hears about it, and
  // "removed" quietly means "banned for good" — the project can never come back, whatever you do in it.
  // Found by starting a session in a removed project in the running app; every unit test was green.
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\p');
    projects.removeProject('D:\\p');
    const removedAt = t.state('D:\\p').removedAt;

    // The scan sees the store — no cached rows, because it does not index a removed project.
    t.setCachedRows([]);

    const older = new Date(new Date(removedAt).getTime() - 60_000).toISOString();
    t.setStorePaths([['D:\\p', older, older]]);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\p').registered, 0, 'the transcripts it left behind do not bring it back');

    // The session that was LIVE when the project was removed (#575). It appends within seconds, so the
    // store's recency is past the tombstone while the session itself began before it. This is the case
    // that made "remove" a no-op for exactly the project the user was working in.
    const newer = new Date(new Date(removedAt).getTime() + 60_000).toISOString();
    t.setStorePaths([['D:\\p', newer, older]]);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\p').registered, 0,
      'a session that was already running does not bring it back, however recently it wrote');

    t.setStorePaths([['D:\\p', newer, newer]]);
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\p').registered, 1, 'but a session that BEGAN after the removal does');
    assert.strictEqual(t.state('D:\\p').removedAt, null);

    // ...and it comes back with its sessions. While it was removed the scan skipped its folder and
    // stamped the mtime memo as up to date on the way past, so nothing would ever have indexed it again:
    // the project would sit in the sidebar EMPTY, its transcripts on disk, with no way to bring them in.
    assert.deepStrictEqual(t.calls.refreshed, [encodeProjectPath('D:\\p')], 'its folder is indexed at once');
  } finally { t.cleanup(); }
});

test('hiding a project that is not on the list is refused, not written invisibly', () => {
  // The silent swallow, one door further along. `hidden` qualifies a LISTED project; setting it on one
  // that is not on the list writes a flag nothing shows and nothing can clear — and the day discovery
  // registers that project, it arrives already hidden, for a reason nobody can see.
  const t = makeCtx();
  try {
    const res = projects.hideProject('D:\\not-listed');
    assert.match(res.error, /not on the list/i);
    assert.strictEqual(t.state('D:\\not-listed'), null, 'and nothing is written');

    // Same after a removal — a hide must not re-arm what the removal just cleared.
    projects.ensureProjectAdded('D:\\p');
    projects.removeProject('D:\\p');
    assert.match(projects.hideProject('D:\\p').error, /not on the list/i);
    assert.strictEqual(t.state('D:\\p').hidden, 0);
  } finally { t.cleanup(); }
});

test('re-adding indexes EVERY store folder of the project, not just the canonical one', () => {
  // Claude's folder-name encoding has changed over time, so one project can own several store folders.
  // While it was removed, each of those had its mtime memo stamped up to date on the way past — so
  // refreshing only the canonical name leaves the others skipped by the reconcile gate, their sessions
  // gone from the cache and their files on disk, until something happens to touch them.
  const t = makeCtx();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-multi-'));
  try {
    t.setFolderMeta('legacy-encoding-of-the-same-project', dir);

    projects.addProject(dir);

    assert.deepStrictEqual(
      [...t.calls.refreshed].sort(),
      [encodeProjectPath(dir), 'legacy-encoding-of-the-same-project'].sort(),
      'both folders are indexed'
    );
  } finally { t.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a tombstone is not missed because Windows spells the path differently', () => {
  // A real store carries the same directory in two casings (#157). A tombstone looked up under the wrong
  // spelling is a tombstone that is not there — and a missed tombstone means a resurrected project.
  if (process.platform !== 'win32') return;
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\Example\\Thing');
    projects.removeProject('D:\\Example\\Thing');
    const removedAt = t.state('D:\\Example\\Thing').removedAt;

    const older = new Date(new Date(removedAt).getTime() - 60_000).toISOString();
    t.setStorePaths([['d:\\example\\thing', older, older]]);   // the same directory, as Codex spelled it
    projects.syncRegistry();

    assert.strictEqual(t.state('d:\\example\\thing'), null, 'the other spelling is not registered behind its back');
    assert.strictEqual(t.state('D:\\Example\\Thing').registered, 0, 'and the removal holds');
  } finally { t.cleanup(); }
});

// --- #566: an act on a project reaches the row that project is FILED under ------------------------
//
// `project_meta` is keyed on the path string and `setProjectState` upserts on it, so an act written at
// the caller's spelling opens a SECOND row instead of changing the one the sidebar reads. The caller
// rarely holds the registered spelling: the sidebar hands out the one that has sessions, and the project
// settings screen sends that string straight back to `removeProject`.
//
// The second spelling here is a trailing separator, because it folds on EVERY platform — a fixture that
// spells one directory two ways by case or by separator is a Windows fixture (#563).
function twoSpellings() {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-spell-'));
  return { real, alias: real + path.sep, drop: () => fs.rmSync(real, { recursive: true, force: true }) };
}

test('#566 remove takes the project off the list when the caller spells the path another way', () => {
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);
    // The per-project settings blob is keyed on the path as well, and either surface may have written it.
    t.ctx.db.setSetting('project:' + real, { displayName: 'as registered' });
    t.ctx.db.setSetting('project:' + alias, { displayName: 'as the sidebar spells it' });

    const res = projects.removeProject(alias);
    assert.strictEqual(res.ok, true, 'it reports success');
    assert.strictEqual(t.state(real).registered, 0, '...and the project it reported about is off the list');
    assert.ok(t.state(real).removedAt, 'the tombstone is on the row that was registered');
    assert.strictEqual(t.state(alias), null, 'no second row is opened for the same directory');
    assert.strictEqual(t.states.size, 1, 'one directory, one row');
    assert.strictEqual(t.ctx.db.getSetting('project:' + real), undefined, 'and neither settings blob is left behind');
    assert.strictEqual(t.ctx.db.getSetting('project:' + alias), undefined);
  } finally { t.cleanup(); drop(); }
});

test('#566 hide reaches the same row instead of refusing a spelling it does not recognise', () => {
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);

    const res = projects.hideProject(alias);
    assert.strictEqual(res.ok, true, 'it is not refused as "not on the list"');
    assert.strictEqual(t.state(real).hidden, 1, 'the registered row is the one that got hidden');
    assert.strictEqual(t.states.size, 1);
  } finally { t.cleanup(); drop(); }
});

test('#566 unhide clears the flag on the project\'s own row, not on a new one beside it', () => {
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);
    projects.hideProject(real);

    projects.unhideProject(alias);
    assert.strictEqual(t.state(real).hidden, 0, 'the hidden project is shown again');
    assert.strictEqual(t.states.size, 1, 'and no phantom row is registered beside it');
  } finally { t.cleanup(); drop(); }
});

test('#566 an explicit re-add buries the tombstone rather than opening a row beside it', () => {
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);
    projects.removeProject(real);

    projects.ensureProjectAdded(alias);          // a session launched in it, spelled the other way
    assert.strictEqual(t.state(real).registered, 1, 'the project is back');
    assert.strictEqual(t.state(real).removedAt, null, 'and its tombstone is buried');
    assert.strictEqual(t.states.size, 1);
  } finally { t.cleanup(); drop(); }
});

test('#566 discovery registers onto the row the tombstone is on', () => {
  // The bring-back reads the tombstone THROUGH the canonical key and then wrote at the store's spelling,
  // so the project came back on a second row while the first one kept the removal. Whichever row the next
  // act found decided what happened, and half of them found the wrong one.
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);
    projects.removeProject(real);
    const removedAt = t.state(real).removedAt;

    const newer = new Date(new Date(removedAt).getTime() + 60_000).toISOString();
    t.setStorePaths([[alias, newer, newer]]);
    projects.syncRegistry();

    assert.strictEqual(t.state(real).registered, 1, 'the registered row is the one that comes back');
    assert.strictEqual(t.state(real).removedAt, null, 'and its tombstone goes with it');
    assert.strictEqual(t.states.size, 1, 'not a second row for the same directory');
  } finally { t.cleanup(); drop(); }
});

test('#566 a database that already carries the phantom row is repaired by pressing Remove again', () => {
  // What an upgraded database looks like: the old removal left a tombstoned row at the sidebar's spelling
  // and the registered row untouched. Pressing Remove again has to reach the registered one — the phantom
  // is not collapsed (that would be a migration), but it must not capture the act either.
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);
    t.ctx.db.setProjectState(alias, { registered: 0, removedAt: new Date(Date.now() - 60_000).toISOString() });
    assert.strictEqual(t.states.size, 2, 'the phantom row is there to begin with');

    projects.removeProject(alias);
    assert.strictEqual(t.state(real).registered, 0, 'the registered row is the one that comes off the list');
    assert.ok(t.state(real).removedAt, 'and it is the one that carries the tombstone now');
  } finally { t.cleanup(); drop(); }
});

test('#566 removing a project that is on no list still leaves its tombstone somewhere', () => {
  // A PIN, not a regression guard — this passed before the fix and has to keep passing. The Projects
  // admin's hard delete calls removeProject unconditionally, including for a project that only exists in
  // a backend's own config, and the tombstone is what stops auto-add offering it back.
  const t = makeCtx();
  try {
    const unlisted = path.join(os.tmpdir(), 'proj-never-listed-566');
    const res = projects.removeProject(unlisted);
    assert.strictEqual(res.ok, true);
    assert.ok(t.state(unlisted).removedAt, 'the tombstone lands at the spelling it was given');
  } finally { t.cleanup(); }
});

test('the tombstone sweep is blind to nothing: a transcript on disk keeps the removal alive', () => {
  // The trap. A removed project is deliberately NOT indexed, so the CACHE is empty for it by
  // construction. Believe the cache and the sweep drops the tombstone on the next pass — and the scan
  // after that resurrects the project from the very transcripts the removal was meant to forget.
  const t = makeCtx();
  const ancient = new Date(Date.now() - 400 * 86400000).toISOString();
  try {
    projects.ensureProjectAdded('D:\\old');
    projects.removeProject('D:\\old');
    t.ctx.db.setProjectState('D:\\old', { removedAt: ancient });   // long past any grace period
    t.setCachedRows([]);                                           // no cached rows: it is not indexed

    t.setStorePaths(['D:\\old']);                                  // ...but the scan still SEES it on disk
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\old').removedAt, ancient, 'the tombstone stays while a session exists');

    t.setStorePaths([]);                                           // now the transcripts are really gone
    projects.syncRegistry();
    assert.strictEqual(t.state('D:\\old').removedAt, null,
      'with nothing left to guard, the tombstone is swept — a NEW session there should register it again');
  } finally { t.cleanup(); }
});

// #282: projectHasSessionsOnDisk answers the tombstone sweep from folder_meta instead of re-deriving every
// folder's cwd off disk (a 256 KB read each, run per reconcile reply — the multi-GB/day IO). These pin the
// meta-trust path AND its safety net (the fs.existsSync guard), which the pre-fix tests never exercised.
test('#282 sweep trusts folder_meta for a folder still on disk — the tombstone is kept', () => {
  const t = makeCtx();
  const ancient = new Date(Date.now() - 400 * 86400000).toISOString();
  const P = 'D:\\meta-project';
  const folder = encodeProjectPath(P);
  try {
    projects.ensureProjectAdded(P);
    projects.removeProject(P);
    t.ctx.db.setProjectState(P, { removedAt: ancient });
    t.setCachedRows([]); t.setStorePaths([]);         // not in `seen` -> projectHasSessionsOnDisk decides
    t.setFolderMeta(folder, P);                       // meta says this folder resolves to P...
    fs.mkdirSync(path.join(t.store, folder));         // ...and it is still on disk
    projects.syncRegistry();
    assert.strictEqual(t.state(P).removedAt, ancient, 'meta-backed sessions on disk keep the removal alive');
  } finally { t.cleanup(); }
});

test('#282 a stale meta row for a folder deleted OUTSIDE Switchboard does NOT keep the tombstone', () => {
  const t = makeCtx();
  const ancient = new Date(Date.now() - 400 * 86400000).toISOString();
  const P = 'D:\\gone-project';
  const folder = encodeProjectPath(P);
  try {
    projects.ensureProjectAdded(P);
    projects.removeProject(P);
    t.ctx.db.setProjectState(P, { removedAt: ancient });
    t.setCachedRows([]); t.setStorePaths([]);
    t.setFolderMeta(folder, P);                       // cache_meta is not GC'd for an externally-deleted folder
    // ...but the folder is NOT on disk. Without the fs.existsSync guard the meta match would keep this
    // tombstone forever; with it, the sweep still drops it, exactly as the old readdir-only check did.
    projects.syncRegistry();
    assert.strictEqual(t.state(P).removedAt, null, 'a stale meta row for a vanished folder must not block the sweep');
  } finally { t.cleanup(); }
});

test('#282 a non-matching meta folder is not trusted; the project\'s own folder on disk still counts', () => {
  const t = makeCtx();
  const ancient = new Date(Date.now() - 400 * 86400000).toISOString();
  const P = 'D:\\wanted';
  const folderP = encodeProjectPath(P);
  const folderOther = encodeProjectPath('D:\\other');
  try {
    projects.ensureProjectAdded(P);
    projects.removeProject(P);
    t.ctx.db.setProjectState(P, { removedAt: ancient });
    t.setCachedRows([]); t.setStorePaths([]);
    t.setFolderMeta(folderOther, 'D:\\other');        // a non-matching meta row (belongs to another project)
    fs.mkdirSync(path.join(t.store, folderP));        // P's OWN encoded folder is on disk (no meta row yet)
    projects.syncRegistry();
    assert.strictEqual(t.state(P).removedAt, ancient,
      'the encoded folder on disk is still found via the fallback -> tombstone kept, no resurrection');
  } finally { t.cleanup(); }
});

// --- auto-hide (#57) -------------------------------------------------------------------------------

test('auto-hide is off when autoHideDays is 0, however stale a project is', () => {
  const t = makeCtx({ autoHideDays: 0 });
  try {
    t.setAdminRows([{ projectPath: 'D:\\ancient', lastActivity: '2020-01-01T00:00:00.000Z' }]);
    projects.applyAutoHide(true);
    assert.deepStrictEqual(t.settings().hiddenProjects, undefined, 'nothing is hidden');
  } finally { t.cleanup(); }
});

test('auto-hide hides a stale project and leaves a fresh one alone', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([
      { projectPath: 'D:\\stale', registered: true, lastActivity: new Date(Date.now() - 60 * 86400000).toISOString() },
      { projectPath: 'D:\\fresh', registered: true, lastActivity: new Date(Date.now() - 1 * 86400000).toISOString() },
    ]);
    projects.applyAutoHide(true);

    // ONLY the flag. It used to also push the path onto `hiddenProjects` — the same list a manual hide
    // wrote to — which made the two states one, and an auto-hidden project could then never come back by
    // itself on activity, the one thing that tells it apart from a hide (#167).
    assert.strictEqual(t.autoHidden.has('D:\\stale'), true);
    assert.strictEqual(t.state('D:\\stale').autoHidden, 1);
    assert.strictEqual(t.state('D:\\stale').hidden, undefined, 'it is not HIDDEN — it is auto-hidden');
    assert.strictEqual(t.autoHidden.has('D:\\fresh'), false);
  } finally { t.cleanup(); }
});

test('auto-hide passes over a project that is not on the list at all', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([
      { projectPath: 'D:\\unlisted', registered: false, lastActivity: new Date(Date.now() - 60 * 86400000).toISOString() },
    ]);
    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has('D:\\unlisted'), false, 'nothing to hide — it is not shown anyway');
  } finally { t.cleanup(); }
});

test('auto-hide never touches a project with a running session', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    // Ancient by every measure — but somebody is working in it right now.
    t.setAdminRows([{ projectPath: 'D:\\live', registered: true, lastActivity: '2020-01-01T00:00:00.000Z' }]);
    t.ctx.activeSessions.set('s1', { exited: false, projectPath: 'D:\\live' });

    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has('D:\\live'), false, 'a live session is activity');

    // ...and an EXITED session is not.
    t.ctx.activeSessions.set('s1', { exited: true, projectPath: 'D:\\live' });
    projects._resetAutoHideThrottle();
    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has('D:\\live'), true);
  } finally { t.cleanup(); }
});

test('auto-hide respects the grace timer, not just the last session', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    // Its sessions are ancient, but it was added/unhidden yesterday — the grace timer is what counts,
    // otherwise re-adding a stale project would hide it again immediately (#57).
    t.setAdminRows([{ projectPath: 'D:\\readded', lastActivity: '2020-01-01T00:00:00.000Z' }]);
    t.ctx.db.setProjectState('D:\\readded', { autoHideResetAt: new Date(Date.now() - 86400000).toISOString() });

    projects.applyAutoHide(true);
    assert.deepStrictEqual(t.settings().hiddenProjects, undefined, 'the reset stamp wins over old sessions');
  } finally { t.cleanup(); }
});

test('auto-hide is throttled — an unforced pass right after another does nothing', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([{ projectPath: 'D:\\a', registered: true, lastActivity: '2020-01-01T00:00:00.000Z' }]);
    projects.applyAutoHide(true);
    assert.deepStrictEqual([...t.autoHidden], ['D:\\a']);

    // A second stale project appears, but the throttle window has not passed: an unforced pass is a no-op.
    t.setAdminRows([
      { projectPath: 'D:\\a', registered: true, autoHidden: true, lastActivity: '2020-01-01T00:00:00.000Z' },
      { projectPath: 'D:\\b', registered: true, lastActivity: '2020-01-01T00:00:00.000Z' },
    ]);
    projects.applyAutoHide();
    assert.deepStrictEqual([...t.autoHidden], ['D:\\a'], 'throttled');

    projects.applyAutoHide(true);
    assert.deepStrictEqual([...t.autoHidden], ['D:\\a', 'D:\\b'], 'forced runs anyway');
  } finally { t.cleanup(); }
});

// --- remap ------------------------------------------------------------------------------------------

test('remapProject moves EVERY backend\'s sessions, not just Claude\'s', () => {
  // The bug, reproduced against a real install before this was written: remapping a project that had
  // Claude AND Codex sessions moved Claude's and left Codex' behind — so one project became two, and the
  // phantom at the old path held the user's Codex history.
  const t = makeCtx();
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-'));
  const codexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-store-'));
  try {
    const oldPath = 'D:\\old';
    const folder = encodeProjectPath(oldPath);
    const folderPath = path.join(t.store, folder);
    fs.mkdirSync(folderPath, { recursive: true });

    // Claude: cwd on every line. A line from another cwd must be left alone.
    // NOTE the file NAME: a Claude row carries NO filePath in the cache (the column exists for the
    // backends whose transcript location cannot be reconstructed — a date-bucketed Codex rollout). Its
    // path follows from the folder and the session id. The first cut of this skipped rows without a
    // filePath, so Claude quietly stayed behind while Codex moved. The fake must therefore lie about
    // nothing: the row below has filePath: null.
    const claudeFile = path.join(folderPath, 'a.jsonl');
    fs.writeFileSync(claudeFile,
      JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'one' } }) + '\n' +
      JSON.stringify({ type: 'assistant', cwd: oldPath, message: { role: 'assistant', content: 'two' } }) + '\n' +
      JSON.stringify({ type: 'user', cwd: 'D:\\somewhere-else', message: { role: 'user', content: 'not mine' } }) + '\n');

    // Codex: cwd once, in the session_meta header — and in a completely different store.
    const codexFile = path.join(codexDir, 'rollout-2026-07-13T12-00-00-x.jsonl');
    fs.writeFileSync(codexFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: oldPath } }) + '\n');

    t.setCachedRows([
      { sessionId: 'a', folder, projectPath: oldPath, filePath: null, backendId: 'claude' },
      { sessionId: 'x', folder, projectPath: oldPath, filePath: codexFile, backendId: 'codex' },
    ]);

    const res = projects.remapProject(oldPath, newDir);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.moved, { claude: 1, codex: 1 }, 'both backends were told');

    const a = fs.readFileSync(claudeFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepStrictEqual(a.map(l => l.cwd), [newDir, newDir, 'D:\\somewhere-else'],
      'Claude moves, and a line belonging to another cwd is untouched');

    const c = JSON.parse(fs.readFileSync(codexFile, 'utf8').trim());
    assert.strictEqual(c.payload.cwd, newDir, 'and Codex comes along instead of staying behind');

    // The folder memo must be re-pointed BEFORE the refresh, or the folder keeps resolving to the old
    // path (folderProjectPath short-circuits while the old directory still exists) and the project
    // vanishes from the sidebar.
    assert.deepStrictEqual(t.calls.refreshed, [folder], 'and the folder is re-indexed');

    // The project keeps its place on the list at the new path — and carries NO tombstone that might have
    // been sitting there, or it would vanish again on the next scan with nothing to say why (#167).
    assert.strictEqual(t.state(newDir).registered, 1);
    assert.strictEqual(t.state(newDir).removedAt, null);
  } finally {
    t.cleanup();
    fs.rmSync(newDir, { recursive: true, force: true });
    fs.rmSync(codexDir, { recursive: true, force: true });
  }
});

test('#286 remapProject re-points EVERY store folder of the project, not just the canonical one', () => {
  // A project can own several store folders (legacy encodings, #245). #282 made the tombstone sweep trust
  // folder_meta, so a sibling left pointing at the old path would make projectHasSessionsOnDisk(newPath)
  // miss it until the next reconcile — a window a sweep could resurrect through. The remap must re-point
  // all of them at once.
  const t = makeCtx();
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-sib-'));
  try {
    const oldPath = 'D:\\Old';
    const canonical = encodeProjectPath(oldPath);
    const sibling = 'legacy-spelling-of-old';         // a second folder the SAME project owns
    fs.mkdirSync(path.join(t.store, canonical));       // on disk, so the remap has a project to move
    t.setFolderMeta(canonical, oldPath);
    t.setFolderMeta(sibling, oldPath);
    t.setCachedRows([]);

    const res = projects.remapProject(oldPath, newDir);
    assert.strictEqual(res.ok, true);

    const meta = t.ctx.db.getAllFolderMeta();
    assert.strictEqual(meta.get(canonical).projectPath, newDir, 'the canonical folder is re-pointed');
    assert.strictEqual(meta.get(sibling).projectPath, newDir,
      'and the legacy-spelling sibling too — projectHasSessionsOnDisk(newDir) is correct the instant remap returns');
  } finally {
    t.cleanup();
    fs.rmSync(newDir, { recursive: true, force: true });
  }
});

test('a project with NO Claude sessions is remappable — it used to be refused outright', () => {
  const t = makeCtx();
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-codex-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-store2-'));
  try {
    const oldPath = 'D:\\codex-only';
    const file = path.join(store, 'rollout-x.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: oldPath } }) + '\n');
    t.setCachedRows([{ sessionId: 'x', projectPath: oldPath, filePath: file, backendId: 'codex' }]);

    // There is no ~/.claude/projects folder for this project at all. That used to be the end of it:
    // "No session data found for this project".
    const res = projects.remapProject(oldPath, newDir);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.moved, { codex: 1 });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8').trim()).payload.cwd, newDir);
  } finally {
    t.cleanup();
    fs.rmSync(newDir, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('remapProject says which backend it could NOT move', () => {
  // Hermes keeps its cwd in a column of a database we may only read (#2914). Its sessions stay at the old
  // path, and the user is told — rather than discovering a phantom project later.
  const t = makeCtx();
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-h-'));
  try {
    t.setCachedRows([{ sessionId: 'h1', projectPath: 'D:\\old', filePath: null, backendId: 'hermes' }]);
    const res = projects.remapProject('D:\\old', newDir);

    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.moved, {}, 'nothing moved');
    assert.deepStrictEqual(res.cannotMove, ['Hermes'], 'and it says so, by name');
  } finally { t.cleanup(); fs.rmSync(newDir, { recursive: true, force: true }); }
});

test('remapProject says which SESSION it could not write, not just which backend (#557)', () => {
  // The other half of the same promise. A live session's transcript is held open by its CLI, so the
  // rename over it can still fail after the retries — and that used to come back as a bare `false`,
  // indistinguishable from "there was nothing of ours in that file". The remap counted it as a success
  // and the user found the session at the old path later, with nothing having said so.
  const t = makeCtx();
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-busy-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-store-busy-'));
  try {
    const oldPath = 'D:\\held-open';
    const file = path.join(store, 'rollout-x.jsonl');
    const before = JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: oldPath } }) + '\n';
    fs.writeFileSync(file, before);
    t.setCachedRows([{ sessionId: 'x', projectPath: oldPath, filePath: file, backendId: 'codex' }]);

    // Windows refusing a rename-over-target while a handle is open, for longer than the retries last.
    const realRename = fs.renameSync;
    fs.renameSync = () => { const err = new Error('EBUSY: simulated'); err.code = 'EBUSY'; throw err; };
    let res;
    try { res = projects.remapProject(oldPath, newDir); } finally { fs.renameSync = realRename; }

    assert.strictEqual(res.ok, true, 'the rest of the remap still ran');
    assert.deepStrictEqual(res.moved, {}, 'but nothing was rewritten');
    assert.deepStrictEqual(res.notMoved, [{ backendId: 'codex', sessionId: 'x', reason: 'busy' }],
      'and the session that stayed behind is named, with why');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'its transcript is untouched');
  } finally {
    t.cleanup();
    fs.rmSync(newDir, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('a remapped project is not auto-hidden out from under the rename', () => {
  // Found in the running app, not in a test: between the rewrite and the next scan the project at the
  // NEW path is momentarily EMPTY — its sessions have not been re-attributed yet. Auto-hide reads "no
  // activity, ever", and no activity is stale by definition. It hides the project. And the scan SKIPS a
  // hidden project — so the sessions never arrive, and the rename stays broken forever.
  const t = makeCtx({ autoHideDays: 10 });
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-ah-'));
  try {
    // The target path is ALREADY auto-hidden (a previous life, or the auto-hide pass that just ran).
    t.ctx.db.setProjectAutoHidden(newDir, 1);

    t.setCachedRows([]);
    fs.mkdirSync(path.join(t.store, encodeProjectPath('D:\\old')), { recursive: true });
    projects.remapProject('D:\\old', newDir);

    assert.strictEqual(t.autoHidden.has(newDir), false,
      'an AUTO hide on the target is cleared — the user is plainly moving a project here');
    assert.ok(t.state(newDir).autoHideResetAt, 'and the grace timer restarts, like an add or an unhide');
    assert.strictEqual(t.state(newDir).registered, 1, 'and the project is on the list at its new path');
  } finally { t.cleanup(); fs.rmSync(newDir, { recursive: true, force: true }); }
});

// #627: the whole remap chain for Claude's trust — `projectMeta.rename` moves the `.claude.json` block, then
// the trust loop asks `projectTrust` at the old path. Both now use the key the CLI reads, so the chain is
// pinned end to end against a real config file in an isolated Claude home.
function withClaudeConfig(projectsTable, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-claude-home-'));
  const saved = process.env.SWITCHBOARD_STORE_CLAUDE;
  const file = path.join(home, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ userID: 'keep', projects: projectsTable }, null, 2));
  process.env.SWITCHBOARD_STORE_CLAUDE = path.join(home, 'projects');
  try { return fn(file); } finally {
    if (saved === undefined) delete process.env.SWITCHBOARD_STORE_CLAUDE; else process.env.SWITCHBOARD_STORE_CLAUDE = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function remapFixture(t) {
  // The old directory is gone by the time a project is remapped; the new one exists.
  const oldPath = path.join(os.tmpdir(), 'remap-gone-' + process.pid + '-' + Date.now());
  const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-new-'));
  const folder = encodeProjectPath(oldPath);
  fs.mkdirSync(path.join(t.store, folder), { recursive: true });
  fs.writeFileSync(path.join(t.store, folder, 'a.jsonl'),
    JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'one' } }) + '\n');
  t.setCachedRows([{ sessionId: 'a', folder, projectPath: oldPath, filePath: null, backendId: 'claude' }]);
  return { oldPath, newDir };
}

test('remapProject carries Claude trust to the key the CLI reads at the new path (#627)', () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const { oldPath, newDir } = remapFixture(t);
  try {
    withClaudeConfig({ [cliProjectKey(oldPath)]: { hasTrustDialogAccepted: true, mcpServers: { one: {} } } }, (file) => {
      assert.strictEqual(projects.remapProject(oldPath, newDir).ok, true);
      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(Object.keys(after.projects), [cliProjectKey(newDir)], 'one block, under the CLI key');
      assert.deepStrictEqual(after.projects[cliProjectKey(newDir)].mcpServers, { one: {} }, 'the rest of the block came along');
      assert.strictEqual(getProjectTrust([newDir], file).get(newDir), true);
      assert.strictEqual(after.userID, 'keep');
    });
  } finally { t.cleanup(); fs.rmSync(newDir, { recursive: true, force: true }); }
});

test('remapProject with several spellings of the old path never trusts a spelling that was not trusted (#627)', () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const { oldPath, newDir } = remapFixture(t);
  try {
    // The first spelling the fold finds carries no trust; another spelling of the same directory does. With
    // the old directory gone, which of them the CLI honoured cannot be told any more.
    const untrusted = cliProjectKey(oldPath);
    const trustedVariant = untrusted.toUpperCase();
    withClaudeConfig({ [untrusted]: { allowedTools: ['Read'] }, [trustedVariant]: { hasTrustDialogAccepted: true } }, (file) => {
      assert.strictEqual(projects.remapProject(oldPath, newDir).ok, true);
      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.notStrictEqual(getProjectTrust([newDir], file).get(newDir), true,
        'the moved block had no trust, and trust is not borrowed from another spelling — the CLI asks again');
      assert.deepStrictEqual(after.projects[cliProjectKey(newDir)].allowedTools, ['Read'], 'the first spelling moved');
      if (process.platform === 'win32') {
        assert.strictEqual(after.projects[trustedVariant].hasTrustDialogAccepted, true, 'the other spelling is left where it was');
      }
    });
  } finally { t.cleanup(); fs.rmSync(newDir, { recursive: true, force: true }); }
});

// #627 continued: Claude keys trust by a repository's ROOT on Windows, so a remap inside, out of or into a
// repository must neither un-trust the shared root nor move a block over the root's own entry.
function repoFixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remap-repo-')));
  const repo = path.join(base, 'Repo-R');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
  const oldPath = path.join(repo, 'old-dir');
  fs.mkdirSync(oldPath);
  const folder = encodeProjectPath(oldPath);
  fs.mkdirSync(path.join(t.store, folder), { recursive: true });
  fs.writeFileSync(path.join(t.store, folder, 'a.jsonl'),
    JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'one' } }) + '\n');
  t.setCachedRows([{ sessionId: 'a', folder, projectPath: oldPath, filePath: null, backendId: 'claude' }]);
  return { base, repo, oldPath };
}

const winOnly = { skip: process.platform !== 'win32' };

test('a remap inside one repository keeps the repository trusted (#627)', winOnly, () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const { base, repo, oldPath } = repoFixture(t);
  try {
    const newDir = path.join(repo, 'new-dir');
    fs.mkdirSync(newDir);
    withClaudeConfig({ [cliProjectKey(repo)]: { hasTrustDialogAccepted: true } }, (file) => {
      assert.strictEqual(projects.remapProject(oldPath, newDir).ok, true);
      assert.strictEqual(getProjectTrust([repo], file).get(repo), true, 'one gate for both paths: nothing to move, nothing to take away');
      assert.strictEqual(getProjectTrust([newDir], file).get(newDir), true);
    });
  } finally { t.cleanup(); fs.rmSync(base, { recursive: true, force: true }); }
});

test('a remap out of a repository leaves the repository trusted and grants nothing it did not own (#627)', winOnly, () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const { base, repo, oldPath } = repoFixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-out-'));
  try {
    withClaudeConfig({ [cliProjectKey(repo)]: { hasTrustDialogAccepted: true } }, (file) => {
      assert.strictEqual(projects.remapProject(oldPath, outside).ok, true);
      assert.notStrictEqual(getProjectTrust([outside], file).get(outside), true,
        'the project was trusted through the repository, not in its own right — the new place asks');
      assert.strictEqual(getProjectTrust([repo], file).get(repo), true, 'and the root every other checkout shares is not un-trusted');
    });
  } finally { t.cleanup(); fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('a remap does not carry trust a project only inherited from a folder above it (#627)', winOnly, () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const holder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remap-inh-')));
  const oldPath = path.join(holder, 'child');
  fs.mkdirSync(oldPath);
  const folder = encodeProjectPath(oldPath);
  fs.mkdirSync(path.join(t.store, folder), { recursive: true });
  fs.writeFileSync(path.join(t.store, folder, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'x' } }) + '\n');
  t.setCachedRows([{ sessionId: 'a', folder, projectPath: oldPath, filePath: null, backendId: 'claude' }]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-inh-new-'));
  try {
    withClaudeConfig({ [cliProjectKey(holder)]: { hasTrustDialogAccepted: true } }, (file) => {
      assert.strictEqual(getProjectTrust([oldPath], file).get(oldPath), true, 'the fixture inherits');
      assert.strictEqual(projects.remapProject(oldPath, outside).ok, true);
      assert.notStrictEqual(getProjectTrust([outside], file).get(outside), true, 'the new place asks: the trust belonged to the folder above');
      assert.strictEqual(getProjectTrust([holder], file).get(holder), true, 'and that folder keeps it');
    });
  } finally { t.cleanup(); fs.rmSync(holder, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('a remap carries trust a project held in its own right (#627)', winOnly, () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const oldBase = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remap-own-')));
  const oldPath = path.join(oldBase, 'plain');
  fs.mkdirSync(oldPath);
  const folder = encodeProjectPath(oldPath);
  fs.mkdirSync(path.join(t.store, folder), { recursive: true });
  fs.writeFileSync(path.join(t.store, folder, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'x' } }) + '\n');
  t.setCachedRows([{ sessionId: 'a', folder, projectPath: oldPath, filePath: null, backendId: 'claude' }]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'remap-own-new-'));
  try {
    // The old path's own key: the block move takes it along, and the trust move finds nothing left to do.
    withClaudeConfig({ [cliProjectKey(oldPath)]: { hasTrustDialogAccepted: true } }, (file) => {
      assert.strictEqual(projects.remapProject(oldPath, outside).ok, true);
      assert.strictEqual(getProjectTrust([outside], file).get(outside), true);
    });
  } finally { t.cleanup(); fs.rmSync(oldBase, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('a remap into another repository never trusts that repository without asking (#627)', winOnly, () => {
  const t = makeCtx();
  const { cliProjectKey, getProjectTrust } = require('../src/backends/claude/config');
  const { base, repo, oldPath } = repoFixture(t);
  try {
    const other = path.join(base, 'Repo-S');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    const newDir = path.join(other, 'b');
    fs.mkdirSync(newDir);
    withClaudeConfig({ [cliProjectKey(repo)]: { hasTrustDialogAccepted: true } }, (file) => {
      assert.strictEqual(projects.remapProject(oldPath, newDir).ok, true);
      assert.notStrictEqual(getProjectTrust([other], file).get(other), true, 'the other repository asks for trust itself');
      assert.strictEqual(getProjectTrust([repo], file).get(repo), true, 'and the repository left behind keeps its trust');
    });
  } finally { t.cleanup(); fs.rmSync(base, { recursive: true, force: true }); }
});

test('a remap into a worktree files the block under the worktree, never over the main repository (#627)', winOnly, () => {
  const t = makeCtx();
  const { cliProjectKey, cliDirKey } = require('../src/backends/claude/config');
  const gone = path.join(os.tmpdir(), 'remap-gone-wt-' + process.pid + '-' + Date.now());
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remap-wt-')));
  try {
    const repo = path.join(base, 'Repo-R');
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
    const wt = path.join(base, 'Wt');
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ' + path.join(repo, '.git', 'worktrees', 'wt') + '\n');
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    const folder = encodeProjectPath(gone);
    fs.mkdirSync(path.join(t.store, folder), { recursive: true });
    fs.writeFileSync(path.join(t.store, folder, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: gone, message: { role: 'user', content: 'x' } }) + '\n');
    t.setCachedRows([{ sessionId: 'a', folder, projectPath: gone, filePath: null, backendId: 'claude' }]);

    const rootBlock = { hasTrustDialogAccepted: true, mcpServers: { rootSrv: {} }, allowedTools: ['Bash'], lastCost: 9 };
    withClaudeConfig({ [cliProjectKey(repo)]: rootBlock, [cliDirKey(gone)]: { hasTrustDialogAccepted: false, mcpServers: { oldSrv: {} } } }, (file) => {
      assert.strictEqual(cliProjectKey(wt), cliProjectKey(repo), 'the fixture is a worktree of the repository');
      assert.strictEqual(projects.remapProject(gone, wt).ok, true);
      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(after.projects[cliProjectKey(repo)], rootBlock, 'the main repository\'s block is untouched');
      assert.deepStrictEqual(after.projects[cliDirKey(wt)].mcpServers, { oldSrv: {} }, 'the moved block sits under the worktree itself');
    });
  } finally { t.cleanup(); fs.rmSync(base, { recursive: true, force: true }); }
});

test('remapProject refuses a target that is not a directory, and a project it cannot find', () => {
  const t = makeCtx();
  try {
    const file = path.join(t.store, 'a-file');
    fs.writeFileSync(file, 'x');
    assert.match(projects.remapProject('D:\\old', file).error, /not a directory/i);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remap2-'));
    // No sessions anywhere, no store folder: there is genuinely nothing to remap.
    assert.match(projects.remapProject('D:\\never-seen', dir).error, /No session data/i);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { t.cleanup(); }
});

// --- deleting a project's sessions, per backend (#171) ----------------------------------------------

test('deletableBackends lists what the project has — and what cannot be deleted, with the reason', () => {
  const t = makeCtx();
  try {
    t.setCachedRows([
      { sessionId: 'a', folder: 'f', projectPath: 'D:\\p', filePath: null, backendId: 'claude' },
      { sessionId: 'b', folder: 'f', projectPath: 'D:\\p', filePath: 'x.jsonl', backendId: 'codex' },
      { sessionId: 'c', folder: 'f', projectPath: 'D:\\p', filePath: 'y.jsonl', backendId: 'codex' },
      { sessionId: 'd', folder: 'f', projectPath: 'D:\\p', filePath: null, backendId: 'hermes' },
    ]);

    const list = projects.deletableBackends('D:\\p');
    const byId = Object.fromEntries(list.map(b => [b.id, b]));

    assert.strictEqual(byId.claude.sessions, 1);
    assert.strictEqual(byId.codex.sessions, 2);
    assert.strictEqual(byId.claude.deletable, true);
    assert.strictEqual(byId.codex.deletable, true);

    // Hermes keeps its sessions in a database we open read-only and may never write (#2914). It is shown
    // — with the reason — rather than offered a switch that would do nothing.
    assert.strictEqual(byId.hermes.deletable, false);
    assert.match(byId.hermes.reason, /only read/i);
  } finally { t.cleanup(); }
});

test('deleting one backend\'s history leaves the others\' alone — files AND rows', () => {
  // The bug: "delete session history" cleared `~/.claude/projects` and nothing else, so a project's Codex
  // rollouts survived — invisible only because the project got hidden in the same breath, and back the
  // day it was unhidden.
  const t = makeCtx();
  const codexStore = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-del-'));
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const folderPath = path.join(t.store, folder);
    fs.mkdirSync(folderPath, { recursive: true });
    const claudeFile = path.join(folderPath, 'a.jsonl');
    fs.writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: projectPath, message: { role: 'user', content: 'x' } }) + '\n');

    const codexFile = path.join(codexStore, 'rollout-x.jsonl');
    fs.writeFileSync(codexFile, JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: projectPath } }) + '\n');

    t.setCachedRows([
      { sessionId: 'a', folder, projectPath, filePath: null, backendId: 'claude' },
      { sessionId: 'x', folder, projectPath, filePath: codexFile, backendId: 'codex' },
    ]);

    // Delete ONLY Claude's.
    const res = projects.deleteProjectSessions(projectPath, ['claude']);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.deleted, { claude: 1 });

    assert.strictEqual(fs.existsSync(claudeFile), false, 'Claude\'s transcript is gone');
    assert.strictEqual(fs.existsSync(folderPath), false, 'and the folder with it — nothing was left in it');
    assert.strictEqual(fs.existsSync(codexFile), true, 'Codex\' rollout is NOT — it was not asked for');

    // The rows go the same way, one by one: only the sessions whose files were deleted. Clearing the
    // cache BY FOLDER would take Codex' row with it — and its file is still on disk.
    assert.deepStrictEqual(t.calls.deletedSessions, ['a']);
    assert.deepStrictEqual(t.calls.deletedSearchSessions, ['a']);
    assert.deepStrictEqual(t.calls.deletedFolders, [], 'the hard delete does not clear the cache by folder');
  } finally {
    t.cleanup();
    fs.rmSync(codexStore, { recursive: true, force: true });
  }
});

// #574: every other project action rearranges a list and can be undone. This one takes files off disk,
// and the process writing into them is one this app started — so it refuses rather than racing it.
test('deleting a project\'s history is refused while this app runs a session in it', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const folderPath = path.join(t.store, folder);
    fs.mkdirSync(folderPath, { recursive: true });
    const claudeFile = path.join(folderPath, 'a.jsonl');
    fs.writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: projectPath, message: { role: 'user', content: 'x' } }) + '\n');
    t.setCachedRows([{ sessionId: 'a', folder, projectPath, filePath: null, backendId: 'claude' }]);

    t.ctx.activeSessions.set('s1', { exited: false, projectPath });

    const res = projects.deleteProjectSessions(projectPath, ['claude']);
    assert.ok(res.error, 'it answers a reason, not ok');
    assert.match(res.error, /running in this project/);
    assert.strictEqual(fs.existsSync(claudeFile), true, 'and the transcript is still there');
    assert.deepStrictEqual(t.calls.deletedSessions, [], 'no row was dropped either');
  } finally { t.cleanup(); }
});

// The other half of the same rule: a session that has ENDED is not a reason to refuse. Without this the
// guard would make the delete unreachable for any project that was ever worked in during this run —
// `activeSessions` keeps the entry, `exited` is what tells the two apart.
test('a session that has exited does not block the delete', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const folderPath = path.join(t.store, folder);
    fs.mkdirSync(folderPath, { recursive: true });
    const claudeFile = path.join(folderPath, 'a.jsonl');
    fs.writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: projectPath, message: { role: 'user', content: 'x' } }) + '\n');
    t.setCachedRows([{ sessionId: 'a', folder, projectPath, filePath: null, backendId: 'claude' }]);

    t.ctx.activeSessions.set('s1', { exited: true, projectPath });

    const res = projects.deleteProjectSessions(projectPath, ['claude']);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(fs.existsSync(claudeFile), false);
  } finally { t.cleanup(); }
});

// A live session in ANOTHER project must not protect this one — the guard asks about the path, and a
// blanket "is anything running" would make the delete unreachable whenever any session is open.
test('a session running elsewhere does not block the delete', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const folderPath = path.join(t.store, folder);
    fs.mkdirSync(folderPath, { recursive: true });
    const claudeFile = path.join(folderPath, 'a.jsonl');
    fs.writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: projectPath, message: { role: 'user', content: 'x' } }) + '\n');
    t.setCachedRows([{ sessionId: 'a', folder, projectPath, filePath: null, backendId: 'claude' }]);

    t.ctx.activeSessions.set('s1', { exited: false, projectPath: 'D:\\somewhere-else' });

    const res = projects.deleteProjectSessions(projectPath, ['claude']);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(fs.existsSync(claudeFile), false);
  } finally { t.cleanup(); }
});

// #578: the other project act a live session refuses. Removing takes no file off disk, which is why it
// was the cheaper half — but since #575 only a session that STARTED after the tombstone brings a project
// back, so the one that is running never does, and the project the user is working in is the one that
// stays off the list.
test('removing a project is refused while this app runs a session in it', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    projects.ensureProjectAdded(projectPath);
    t.ctx.db.setSetting('project:' + projectPath, { displayName: 'kept' });
    t.setCachedRows([{ sessionId: 'a', projectPath, folder: encodeProjectPath(projectPath), backendId: 'claude' }]);
    const notifiedBefore = t.calls.notified;

    t.ctx.activeSessions.set('s1', { exited: false, projectPath });

    const res = projects.removeProject(projectPath);
    assert.ok(res.error, 'it answers a reason, not ok');
    assert.match(res.error, /session is running in this project/, 'and names the running session as the reason');
    assert.match(res.error, /hide it instead/, 'and points at the act that still works');

    // A refused removal changes NOTHING else — the failure mode #574's renderer half had, one act over.
    assert.strictEqual(t.state(projectPath).registered, 1, 'the project is still on the list');
    assert.ok(!t.state(projectPath).removedAt, 'no tombstone was written');
    assert.deepStrictEqual(t.calls.deletedSessions, [], 'no cached row was dropped');
    assert.deepStrictEqual(t.ctx.db.getSetting('project:' + projectPath), { displayName: 'kept' },
      'and the per-project settings blob is untouched');
    assert.strictEqual(t.calls.notified, notifiedBefore, 'nothing was announced to the renderer either');
  } finally { t.cleanup(); }
});

// The refusal names the number, because "a session" reads wrong for three of them — the same reason
// `liveSessionsIn` counts instead of answering yes/no.
test('the removal refusal counts the sessions it is refusing for', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    projects.ensureProjectAdded(projectPath);
    t.ctx.activeSessions.set('s1', { exited: false, projectPath });
    t.ctx.activeSessions.set('s2', { exited: false, projectPath });

    assert.match(projects.removeProject(projectPath).error, /^2 sessions are running/);
  } finally { t.cleanup(); }
});

// The other half of the rule, both ways round: an ENDED session is not a reason to refuse, and a session
// in another project is not this project's. Without either, the removal would be unreachable for any
// project that was ever worked in during this run — `activeSessions` keeps the entry.
test('an exited session, and a session elsewhere, do not block the removal', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\p');
    t.ctx.activeSessions.set('s1', { exited: true, projectPath: 'D:\\p' });
    t.ctx.activeSessions.set('s2', { exited: false, projectPath: 'D:\\somewhere-else' });

    assert.strictEqual(projects.removeProject('D:\\p').ok, true);
    assert.strictEqual(t.state('D:\\p').registered, 0);
    assert.ok(t.state('D:\\p').removedAt, 'the tombstone is there');
  } finally { t.cleanup(); }
});

// The question is about the DIRECTORY, not about the string a terminal was opened with. A session started
// under the other spelling — a junction, a `subst` drive, another case, or the trailing separator this
// fixture uses because it folds on every platform — is a session in the project (#245, #563).
test('#578 a session opened under another spelling of the directory still blocks the removal', () => {
  const t = makeCtx();
  const { real, alias, drop } = twoSpellings();
  try {
    projects.ensureProjectAdded(real);
    t.ctx.activeSessions.set('s1', { exited: false, projectPath: alias });

    const res = projects.removeProject(real);
    assert.ok(res.error, 'the other spelling is the same directory');
    assert.strictEqual(t.state(real).registered, 1, 'and the project stayed on the list');
  } finally { t.cleanup(); drop(); }
});

// What the refusal points AT has to keep working, or the user is left with a "no" and no move. Hiding
// writes a flag and takes nothing off the list, so a running session is no reason to refuse it — and this
// pins that nobody adds a guard there by symmetry with the other two acts.
test('#578 hiding a project still works while a session is live in it', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    projects.ensureProjectAdded(projectPath);
    t.ctx.activeSessions.set('s1', { exited: false, projectPath });

    const res = projects.hideProject(projectPath);
    assert.strictEqual(res.ok, true, 'the act the refusal names is not refused itself');
    assert.strictEqual(t.state(projectPath).hidden, 1);
  } finally { t.cleanup(); }
});

test('a session that MOVED into another project is not destroyed with this one', () => {
  // The one that hurt. Claude's store folder is keyed on the cwd a session STARTED from, and since #157 a
  // session belongs to the tree it WORKS in — so one folder can hold sessions of two projects. Deleting
  // the project by removing its folders took the other project's transcripts with it: never counted,
  // never offered, and not recoverable.
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const folderPath = path.join(t.store, folder);
    fs.mkdirSync(folderPath, { recursive: true });

    const mine = path.join(folderPath, 'a.jsonl');
    const movedOut = path.join(folderPath, 'b.jsonl');       // same folder, now belongs to D:\other
    fs.writeFileSync(mine, '{}');
    fs.writeFileSync(movedOut, '{}');

    t.setCachedRows([
      { sessionId: 'a', folder, projectPath, filePath: null, backendId: 'claude' },
      { sessionId: 'b', folder, projectPath: 'D:\\other', filePath: null, backendId: 'claude' },
    ]);

    const res = projects.deleteProjectSessions(projectPath, ['claude']);
    assert.deepStrictEqual(res.deleted, { claude: 1 }, 'one session — the one that is actually this project\'s');
    assert.strictEqual(fs.existsSync(mine), false);
    assert.strictEqual(fs.existsSync(movedOut), true, 'the session that moved to another project survives');
    assert.strictEqual(fs.existsSync(folderPath), true, 'and its folder with it — it is not empty');
    assert.deepStrictEqual(t.calls.deletedSessions, ['a'], 'and the other project keeps its row');
  } finally { t.cleanup(); }
});

test('a subagent transcript goes with its project — it has no filePath to follow', () => {
  // A Claude row carries no `filePath`; the transcript is reconstructed from folder + session id, and a
  // subagent's file sits under the parent's directory. Without parentSessionId/agentId on the row that
  // path came out wrong, so the subagent was silently left behind.
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const subDir = path.join(t.store, folder, 'parent-1', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const parent = path.join(t.store, folder, 'parent-1.jsonl');
    const sub = path.join(subDir, 'agent-7.jsonl');
    fs.writeFileSync(parent, '{}');
    fs.writeFileSync(sub, '{}');

    t.setCachedRows([
      { sessionId: 'parent-1', folder, projectPath, filePath: null, backendId: 'claude' },
      { sessionId: 'sub:parent-1:7', folder, projectPath, filePath: null, backendId: 'claude', parentSessionId: 'parent-1', agentId: '7' },
    ]);

    projects.deleteProjectSessions(projectPath, ['claude']);
    assert.strictEqual(fs.existsSync(sub), false, 'the subagent transcript is gone too');
    assert.strictEqual(fs.existsSync(parent), false);
  } finally { t.cleanup(); }
});

test('a subagent the cache never saw still goes with its parent — files, sidecar and all', () => {
  // Found by mutation testing: the line that removes a parent's `subagents/` directory was held by NO
  // test. The test above only looked like it covered this — its subagent had a cached ROW, so its file was
  // in the delete list on its own account and would have gone with or without that line.
  //
  // A subagent with no row is not exotic: it has not been scanned yet, or it was written by a parser
  // version whose rows were dropped. Delete the project's history and its transcript would sit on disk for
  // ever, orphaned — belonging to a project that no longer exists, and reachable by nothing.
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    const subDir = path.join(t.store, folder, 'parent-1', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    const parent = path.join(t.store, folder, 'parent-1.jsonl');
    const parentMeta = path.join(t.store, folder, 'parent-1.meta.json');
    const orphanSub = path.join(subDir, 'agent-9.jsonl');
    const orphanMeta = path.join(subDir, 'agent-9.meta.json');
    for (const f of [parent, parentMeta, orphanSub, orphanMeta]) fs.writeFileSync(f, '{}');

    // ONLY the parent is in the cache. The subagent is on disk and nowhere else.
    t.setCachedRows([{ sessionId: 'parent-1', folder, projectPath, filePath: null, backendId: 'claude' }]);

    const res = projects.deleteProjectSessions(projectPath, ['claude']);

    assert.strictEqual(fs.existsSync(parent), false);
    assert.strictEqual(fs.existsSync(parentMeta), false, 'the sidecar goes with the transcript');
    assert.strictEqual(fs.existsSync(orphanSub), false, 'and so does the subagent nobody had indexed');
    assert.strictEqual(fs.existsSync(subDir), false, 'its directory with it');
    assert.deepStrictEqual(res.deleted, { claude: 1 }, 'counted as the one session it is — the parent');
  } finally { t.cleanup(); }
});

test('clearing one backend keeps the project\'s tags while another backend still has sessions', () => {
  // pruneProjectIfGone wipes a project's tags, handoffs and favourites, and it only ever looked in
  // CLAUDE's store. Clearing the Claude history of a project that also has Codex sessions therefore read
  // as "nothing left" and threw all of that away — while the Codex sessions carried on being listed.
  const t = makeCtx();
  const codexStore = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-keep-'));
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    fs.mkdirSync(path.join(t.store, folder), { recursive: true });
    fs.writeFileSync(path.join(t.store, folder, 'a.jsonl'), '{}');
    const codexFile = path.join(codexStore, 'rollout-x.jsonl');
    fs.writeFileSync(codexFile, '{}');

    t.setCachedRows([
      { sessionId: 'a', folder, projectPath, filePath: null, backendId: 'claude' },
      { sessionId: 'x', folder, projectPath, filePath: codexFile, backendId: 'codex' },
    ]);

    projects.deleteProjectSessions(projectPath, ['claude']);
    assert.deepStrictEqual(t.calls.prunedProjects, [], 'the project is not forgotten — Codex is still in it');
  } finally {
    t.cleanup();
    fs.rmSync(codexStore, { recursive: true, force: true });
  }
});

test('a backend that cannot delete is refused by name, not silently skipped', () => {
  const t = makeCtx();
  try {
    t.setCachedRows([{ sessionId: 'h', folder: 'f', projectPath: 'D:\\p', filePath: null, backendId: 'hermes' }]);

    const res = projects.deleteProjectSessions('D:\\p', ['hermes']);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.deleted, {}, 'nothing was deleted');
    assert.strictEqual(res.refused.length, 1, 'and the user is told which, by name');
    assert.strictEqual(res.refused[0].label, 'Hermes');
    assert.strictEqual(res.refused[0].kind, 'unsupported',
      'known before the dialog opened, so it does not stop the removal the dialog offered');
    assert.ok(res.refused[0].reason, 'the backend words the reason itself');
  } finally { t.cleanup(); }
});

// --- a delete that removed nothing must not report success (#580) -------------------------------------
//
// `deleteProjectSessions` used to answer `{ok: true}` on a partial failure: a `deleteSessions` that threw
// was logged and skipped, and one answering `{removed: 0}` was skipped in silence. Either way `deleted`
// and `refused` came back empty together, the renderer fired NO toast at all, and it carried on to
// `removeProject`. History on disk, project gone, cached rows cleared — the shape #574 was filed for,
// reached through the SUCCESS path rather than the error path.

// Stand-in backends for the two failures that can only happen DURING the delete — a real descriptor
// cannot be made to throw or to remove nothing without lying about its store. The registry is the real
// one everywhere else in this file, so only `get` is intercepted.
function withFakeBackends(t, byId) {
  const real = t.ctx.backends;
  t.ctx.backends = {
    get: (bid) => (Object.prototype.hasOwnProperty.call(byId, bid) ? byId[bid] : real.get(bid)),
    launchable: () => real.launchable(),
  };
}

const fakeBackend = (id, label, deleteSessions) => ({
  id, label, deleteSessions, transcriptPathFor: (r) => r.filePath,
});

test('#580: a backend whose delete THREW reaches the caller as a refusal, not as silence', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const transcript = path.join(t.store, 'x.jsonl');
    fs.writeFileSync(transcript, 'x');
    t.setCachedRows([{ sessionId: 'x', folder: 'f', projectPath, filePath: transcript, backendId: 'demo' }]);
    withFakeBackends(t, {
      demo: fakeBackend('demo', 'Demo', () => {
        const err = new Error('EACCES: permission denied, unlink \'D:\\p\\x.jsonl\'');
        err.code = 'EACCES';
        throw err;
      }),
    });

    const res = projects.deleteProjectSessions(projectPath, ['demo']);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.deleted, {}, 'nothing was deleted');
    assert.strictEqual(res.refused.length, 1, 'and the backend that kept its history says so');
    assert.strictEqual(res.refused[0].backendId, 'demo');
    assert.strictEqual(res.refused[0].kind, 'failed', 'the kind the renderer stops the whole action on');
    assert.ok(res.refused[0].reason, 'with a sentence for the user');
    assert.ok(!/unlink|D:\\\\p/.test(res.refused[0].reason),
      'and the raw filesystem message stays in the log, where the path belongs (#457)');
    assert.deepStrictEqual(t.calls.deletedSessions, [],
      'the row stays where its transcript is — clearing it removes the way to ask again');
  } finally { t.cleanup(); }
});

test('#580: a backend that removed NOTHING is a refusal too', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const transcript = path.join(t.store, 'x.jsonl');
    fs.writeFileSync(transcript, 'x');
    t.setCachedRows([{ sessionId: 'x', folder: 'f', projectPath, filePath: transcript, backendId: 'demo' }]);
    withFakeBackends(t, { demo: fakeBackend('demo', 'Demo', () => ({ removed: 0 })) });

    const res = projects.deleteProjectSessions(projectPath, ['demo']);
    assert.strictEqual(res.refused.length, 1, 'silence is what let "delete the history" delete nothing');
    assert.strictEqual(res.refused[0].kind, 'empty');
    assert.match(res.refused[0].reason, /still on disk/, 'and the user is told what that means');
    assert.deepStrictEqual(t.calls.prunedProjects, [], 'nothing was forgotten on the strength of it');
  } finally { t.cleanup(); }
});

test('a missing Claude transcript does not block removal of an existing project', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    t.setCachedRows([{ sessionId: 'gone', folder, projectPath, filePath: null, backendId: 'claude' }]);

    const res = projects.deleteProjectSessions(projectPath, ['claude']);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.refused, [], 'there is no history left to keep');
    assert.deepStrictEqual(t.calls.deletedSessions, ['gone'], 'the stale cache row is cleared');
    assert.deepStrictEqual(t.calls.deletedSearchSessions, ['gone'], 'the search row is cleared too');
  } finally { t.cleanup(); }
});

test('#951: a session is gone from the list although its search text could not be deleted; the next launch takes the text out', () => {
  for (const onDisk of [true, false]) {
    const t = makeCtx();
    const projectPath = 'D:\\p';
    const folder = encodeProjectPath(projectPath);
    if (onDisk) {
      fs.mkdirSync(path.join(t.store, folder), { recursive: true });
      fs.writeFileSync(path.join(t.store, folder, 'gone.jsonl'), '{}\n');
    }
    t.setCachedRows([{ sessionId: 'gone', folder, projectPath, filePath: null, backendId: 'claude' }]);
    t.ctx.db.deleteSearchSession = () => { throw new Error('SQLITE_BUSY'); };
    projects.deleteProjectSessions(projectPath, ['claude']);
    assert.deepStrictEqual(t.calls.deletedSessions, ['gone']);
    t.cleanup();
  }
});

test('#580: a backend with no sessions HERE is not a refusal — there was nothing to keep', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    t.setCachedRows([]);
    withFakeBackends(t, {
      demo: fakeBackend('demo', 'Demo', () => { throw new Error('should never be asked'); }),
    });

    const res = projects.deleteProjectSessions(projectPath, ['demo']);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.refused, [],
      'or a backend that was never in the project would block the removal for good');
  } finally { t.cleanup(); }
});

test('#580: one backend deleting does not cover for another one keeping', () => {
  const t = makeCtx();
  try {
    const projectPath = 'D:\\p';
    const wentFile = path.join(t.store, 'x.jsonl');
    const keptFile = path.join(t.store, 'y.jsonl');
    fs.writeFileSync(wentFile, 'x');
    fs.writeFileSync(keptFile, 'y');
    t.setCachedRows([
      { sessionId: 'x', folder: 'f', projectPath, filePath: wentFile, backendId: 'went' },
      { sessionId: 'y', folder: 'f', projectPath, filePath: keptFile, backendId: 'kept' },
    ]);
    withFakeBackends(t, {
      went: fakeBackend('went', 'Went', () => ({ removed: 1 })),
      kept: fakeBackend('kept', 'Kept', () => ({ removed: 0 })),
    });

    const res = projects.deleteProjectSessions(projectPath, ['went', 'kept']);
    assert.strictEqual(res.deleted.went, 1, 'what went, went');
    assert.deepStrictEqual(t.calls.deletedSessions, ['x'], 'and only its rows went with it');
    assert.strictEqual(res.refused.length, 1, 'while what stayed is still reported');
    assert.strictEqual(res.refused[0].backendId, 'kept');
  } finally { t.cleanup(); }
});

// The renderer's half of #580, read as SOURCE. `projects-admin.js` is a classic renderer script with no
// seam a `node --test` process can reach — this pins the regression that will actually happen: somebody
// tidying the two `return`s in the remove branch into one, or dropping the refusal one as redundant
// because the toast above it already says something. It cannot tell you the branch behaves; only a click
// can (CLAUDE.md reflex 2).
test('#580: the renderer stops before removeProject when a delete kept a history', () => {
  const src = stripComments(fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'panels', 'projects-admin.js'), 'utf8'));
  const start = src.indexOf("action === 'remove'");
  assert.ok(start !== -1, 'the remove branch should still be in projects-admin.js');
  const end = src.indexOf('removeProject(path)', start);
  assert.ok(end !== -1, 'and it should still end at the removeProject call this guard is about');
  const branch = src.slice(start, end);

  assert.match(branch, /r\.error[\s\S]*?return;/,
    'an errored delete still stops the whole action (#574)');
  assert.match(branch, /refus[\s\S]*?kind[\s\S]*?unsupported[\s\S]*?return;/,
    'and so does a delete that TRIED and kept the history — anything but an "unsupported" refusal (#580)');
});

test('a delete never leaves the store it belongs to', () => {
  // The paths come from cached rows. A row is data, and data can be wrong — a stale or tampered
  // filePath must not turn "delete this project's Codex history" into "delete that file over there".
  const { deleteTranscripts } = require('../src/backends/delete-sessions');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  try {
    const inside = path.join(store, 'mine.jsonl');
    const stranger = path.join(outside, 'not-mine.jsonl');
    fs.writeFileSync(inside, '{}');
    fs.writeFileSync(stranger, '{}');

    const res = deleteTranscripts([inside, stranger], store);

    assert.strictEqual(res.removed, 1);
    assert.deepStrictEqual(res.failed, [stranger], 'and it says which it refused');
    assert.strictEqual(fs.existsSync(inside), false);
    assert.strictEqual(fs.existsSync(stranger), true, 'a file outside the store is never touched');
  } finally {
    fs.rmSync(store, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// --- prune (#55) -----------------------------------------------------------------------------------

test('pruneProjectIfGone keeps a project that still has sessions on disk', () => {
  const t = makeCtx();
  try {
    const p = 'D:\\keeper';
    const folder = path.join(t.store, encodeProjectPath(p));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 's.jsonl'), JSON.stringify({ type: 'user', cwd: p }) + '\n');

    assert.strictEqual(projects.projectHasSessionsOnDisk(p), true);
    assert.strictEqual(projects.pruneProjectIfGone(p), false, 'still restorable — do not forget it');
  } finally { t.cleanup(); }
});

test('pruneProjectIfGone forgets a project with nothing left to restore', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\gone');
    projects.ensureProjectAdded('D:\\other');
    projects.hideProject('D:\\gone');

    assert.strictEqual(projects.projectHasSessionsOnDisk('D:\\gone'), false);
    assert.strictEqual(projects.pruneProjectIfGone('D:\\gone'), true);

    // The register row IS the project_meta row (#167), so the entry and the hide flag go with it — one
    // delete, not a settings blob to comb through. A tombstone is written back (#684, below).
    assert.strictEqual(t.states.has('D:\\gone'), false, 'its per-project row goes');
    assert.strictEqual(t.states.has('D:\\other'), true, 'without taking the neighbours');
  } finally { t.cleanup(); }
});

// #684: the Remove dialog runs `removeProject` (tombstone, cache purged) and then the config removal, whose
// prune decides by the cache and Claude's store alone. With only Codex or Pi transcripts left that read as
// "nothing left", and the prune took the tombstone with it, so the next scan listed the project again.
test('#684: a prune after a removal keeps the tombstone, and only the sweep takes it', () => {
  const t = makeCtx();
  try {
    const p = 'D:\\codex-only';
    projects.ensureProjectAdded(p);
    projects.ensureProjectAdded('D:\\other');
    assert.ok(!projects.removeProject(p, { quiet: true }).error);
    const removedAt = t.ctx.db.getProjectTombstones().get(p);
    assert.ok(removedAt, 'the removal wrote a tombstone');

    assert.strictEqual(projects.pruneProjectIfGone(p), true, 'the rest of the footprint is still forgotten');
    assert.ok(t.calls.prunedProjects.includes(p));
    assert.strictEqual(t.ctx.db.getProjectTombstones().get(p), removedAt, 'the tombstone stands, with its time');
    const row = t.states.get(p);
    assert.ok(row && !row.registered && !row.hidden, 'as a bare tombstone: not listed, not hidden');
    assert.strictEqual(t.states.has('D:\\other'), true);
  } finally { t.cleanup(); }
});

test('#684: called with another spelling, the prune keeps the tombstone on the register row', () => {
  const t = makeCtx();
  try {
    const registered = 'D:\\codex-only';
    projects.ensureProjectAdded(registered);
    assert.ok(!projects.removeProject(registered, { quiet: true }).error);
    const removedAt = t.ctx.db.getProjectTombstones().get(registered);
    assert.strictEqual(projects.pruneProjectIfGone(registered + path.sep), true);
    assert.strictEqual(t.ctx.db.getProjectTombstones().get(registered), removedAt);
  } finally { t.cleanup(); }
});

test('#684: a prune that cannot read the tombstones forgets nothing', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\gone');
    t.ctx.db.getProjectTombstones = () => { throw new Error('busy'); };
    assert.strictEqual(projects.pruneProjectIfGone('D:\\gone'), false);
    assert.strictEqual(t.calls.prunedProjects.length, 0);
  } finally { t.cleanup(); }
});

test('#684: a prune of a project that was never removed leaves no row behind', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded('D:\\gone');
    assert.strictEqual(projects.pruneProjectIfGone('D:\\gone'), true);
    assert.strictEqual(t.states.has('D:\\gone'), false);
    assert.strictEqual(t.ctx.db.getProjectTombstones().has('D:\\gone'), false);
  } finally { t.cleanup(); }
});

// #579: the prune is the ONE act here that destroys data, and it is the one register write #566 never
// reached — `deleteProjectRefs` is an exact-match DELETE and this writer does not go through
// `setProjectState`, which is what that follow-up grepped for. Called with a spelling the register does
// not hold, it dropped the tags and the settings blob and left the register row — entry, hide flags and
// tombstone — standing.
test('#579: the prune drops the row the register HOLDS, not only the spelling it was called with', () => {
  const t = makeCtx();
  try {
    const registered = 'D:\\gone';
    const asCalled = registered + path.sep;      // the same directory, spelled the way the caller had it
    projects.ensureProjectAdded(registered);
    projects.ensureProjectAdded('D:\\other');
    assert.strictEqual(t.states.has(registered), true, 'the register holds one row, under one spelling');

    assert.strictEqual(projects.pruneProjectIfGone(asCalled), true);

    assert.ok(t.calls.prunedProjects.includes(registered),
      'the destructive act addresses the register row the way a write to the register does');
    assert.ok(t.calls.prunedProjects.includes(asCalled),
      'and the caller\'s own spelling too — the tags and the project:<path> settings blob are keyed on '
      + 'that string, so resolving to the register row alone would leave half the footprint behind');
    assert.strictEqual(t.states.has(registered), false, 'so the row is really gone');
    assert.strictEqual(t.states.has('D:\\other'), true, 'without taking the neighbours');
  } finally { t.cleanup(); }
});

// --- the project manager's config-only rows (#595, #601) -------------------------------------------------
// `getProjectsAdmin` appends the projects only a backend's own config knows and then answers `nestUnder`
// a second time over every row. Two cases need that second pass; without it the suite stayed green.
function withConfigBackend(t, known) {
  // One backend that keeps a per-project config store and nothing else, standing in for the real ones, so
  // what the test reads is the config this test declared and not a real CLI's file.
  const fake = {
    id: 'cfgfake', label: 'Config fake',
    projectMeta: { knownProjects: () => known, getMany: () => new Map() },
  };
  t.ctx.backends = Object.assign(Object.create(backends), { launchable: () => [fake] });
}

test('#601: a worktree known only to a backend config groups under its cached project', () => {
  const t = makeCtx();
  try {
    const project = path.join(os.tmpdir(), 'sb601-a');
    const worktree = path.join(project, '.claude', 'worktrees', 'feat');
    t.setAdminRows([{ projectPath: project, worktreeRoot: null, nestUnder: null, registered: true }]);
    withConfigBackend(t, [worktree]);

    const res = projects.getProjectsAdmin();
    assert.ok(res.ok, res.error);
    const row = res.projects.find(r => r.projectPath === worktree);
    assert.ok(row && row.configOnly, 'appended as a config-only row');
    assert.strictEqual(row.nestUnder, project, 'and grouped under its project, not drawn flat');
  } finally { t.cleanup(); }
});

test('#601: a cached worktree groups under a project known only to a backend config, spelled its way', () => {
  const t = makeCtx();
  try {
    const project = path.join(os.tmpdir(), 'sb601-b');
    const worktree = path.join(project, '.claude', 'worktrees', 'x');
    const asConfigSpellsIt = project + path.sep;
    // buildProjectsAdmin had no row for the project, so it could name no parent.
    t.setAdminRows([{ projectPath: worktree, worktreeRoot: project, nestUnder: null, registered: true }]);
    withConfigBackend(t, [asConfigSpellsIt]);

    const res = projects.getProjectsAdmin();
    assert.ok(res.ok, res.error);
    const row = res.projects.find(r => r.projectPath === worktree);
    assert.strictEqual(row.nestUnder, asConfigSpellsIt, 'the row that is there, matched canonically');
  } finally { t.cleanup(); }
});

// --- misc -----------------------------------------------------------------------------------------

test('toggleFavorite reports the state it just set', () => {
  const t = makeCtx();
  try {
    assert.deepStrictEqual(projects.toggleFavorite('D:\\a'), { favorited: true });
    assert.deepStrictEqual(projects.toggleFavorite('D:\\a'), { favorited: false });
  } finally { t.cleanup(); }
});

test('browseFolder returns null when the dialog is cancelled', async () => {
  const t = makeCtx();
  try {
    assert.strictEqual(await projects.browseFolder(), null);
  } finally { t.cleanup(); }
});

// --- auto-hide RELEASES, too (#184) ----------------------------------------------------------------
//
// An auto-hide is the machine's decision, and the one thing that separates it from a hide is that the
// machine takes it back by itself. It never did: the sweep only ever SET the flag, and nothing but an
// unhide by hand or a remap cleared it. A project that went quiet long enough was gone for good, however
// much work went into it afterwards — and the registry's own contract says the opposite.

test('#184: an auto-hidden project comes back when work happens in it again', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([{ projectPath: 'D:\revived', registered: true, lastActivity: '2020-01-01T00:00:00.000Z' }]);
    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has('D:\revived'), true, 'stale: hidden');

    // A session runs there today.
    t.setAdminRows([{
      projectPath: 'D:\revived', registered: true, autoHidden: true,
      lastActivity: new Date().toISOString(),
    }]);
    projects._resetAutoHideThrottle();
    projects.applyAutoHide(true);

    assert.strictEqual(t.autoHidden.has('D:\revived'), false, 'activity brings it back by itself');
    assert.strictEqual(t.state('D:\revived').autoHidden, 0);
    assert.strictEqual(t.state('D:\revived').autoHideResetAt, undefined,
      'only the flag goes — no grace period it did not earn, so it can age out again');
  } finally { t.cleanup(); }
});

test('#184: a live session brings an auto-hidden project back, whatever its timestamps say', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([{
      projectPath: 'D:\live', registered: true, autoHidden: true,
      lastActivity: '2020-01-01T00:00:00.000Z',
    }]);
    t.ctx.db.setProjectState('D:\live', { autoHidden: 1 });
    t.ctx.activeSessions.set('s1', { exited: false, projectPath: 'D:\live' });

    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has('D:\live'), false, 'somebody is working in it right now');
  } finally { t.cleanup(); }
});

// The auto-hide pass asks `liveSessionsIn` now instead of folding `ctx.activeSessions` into a Set of its
// own. The two agreed, which is the state two readings of one question are in right up until they do not
// — and #578's acceptance wants exactly one asker. These two pin the behaviour across the fold: the
// canonical key (#245) and the exited flag both still apply where the auto-hide reads them.
test('a live session under ANOTHER spelling of the directory still protects the project', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    const projectPath = 'D:\\live-linked';
    t.setAdminRows([{ projectPath, registered: true, lastActivity: '2020-01-01T00:00:00.000Z' }]);
    t.ctx.activeSessions.set('s1', { exited: false, projectPath: projectPath + path.sep });

    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has(projectPath), false,
      'a terminal opened under the other spelling of the directory is still a session in it');
  } finally { t.cleanup(); }
});

test('a session that has EXITED does not hold a stale project open', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    const projectPath = 'D:\\dead-session';
    t.setAdminRows([{ projectPath, registered: true, lastActivity: '2020-01-01T00:00:00.000Z' }]);
    t.ctx.activeSessions.set('s1', { exited: true, projectPath });

    projects.applyAutoHide(true);
    assert.strictEqual(t.autoHidden.has(projectPath), true,
      'the map holds sessions this app STARTED, not sessions still running');
  } finally { t.cleanup(); }
});

// The #578 precondition, as a source check. There is no behavioural way to ask "how many times does this
// module read the live-session map" — the two readings agreed, so any behavioural test passes against
// both. What it pins is the regression that will actually happen: somebody inlining the fold back into
// `applyAutoHide` because a walk per row looks wasteful next to a Set built once.
test('#578 precondition: "is a session live in this project" is asked in exactly ONE place', () => {
  const src = stripComments(fs.readFileSync(
    path.join(__dirname, '..', 'src', 'projects', 'projects.js'), 'utf8'));
  const readers = (src.match(/ctx\.activeSessions/g) || []).length;
  assert.strictEqual(readers, 1,
    'projects.js must read ctx.activeSessions only in liveSessionsIn — every other caller asks that');
});

test('#184: a hide the USER made is not undone by activity', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([{
      projectPath: 'D:\hidden-by-hand', registered: true, hidden: true,
      lastActivity: new Date().toISOString(),
    }]);
    t.ctx.db.setProjectState('D:\hidden-by-hand', { hidden: 1, registered: 1 });

    projects.applyAutoHide(true);
    assert.strictEqual(t.state('D:\hidden-by-hand').hidden, 1,
      'that is the entire point of saying hide — new sessions do not bring it back');
  } finally { t.cleanup(); }
});

test('#184: switching auto-hide off gives back every project it was holding', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([
      { projectPath: 'D:\a', registered: true, lastActivity: '2020-01-01T00:00:00.000Z' },
      { projectPath: 'D:\b', registered: true, lastActivity: '2020-01-01T00:00:00.000Z' },
    ]);
    projects.applyAutoHide(true);
    assert.deepStrictEqual([...t.autoHidden], ['D:\a', 'D:\b']);

    // The user turns the feature off. A machine that is no longer running may not keep holding projects.
    t.settings().autoHideDays = 0;
    projects._resetAutoHideThrottle();
    projects.applyAutoHide(true);

    assert.deepStrictEqual([...t.autoHidden], [], 'every auto-hide is given back');
    assert.strictEqual(t.state('D:\a').autoHidden, 0);
  } finally { t.cleanup(); }
});

// --- what the sidebar is NOT showing (#183) ---------------------------------------------------------
//
// A session in a project that is not on the list is indexed and searchable and painted nowhere. That is
// correct — the register decides, and in manual mode discovery may not write to it — and it is silent,
// which is not: the session you were in an hour ago is simply not there. `unlistedProjects` is what the
// sidebar's notice counts, and it must never offer something the register itself would refuse.

test('#183: unlistedProjects lists the projects that have sessions and are not on the list', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    t.setAdminRows([
      { projectPath: 'D:\\listed', registered: true, sessionCount: 3, lastActivity: '2026-07-01T10:00:00.000Z' },
      { projectPath: 'D:\\unlisted', registered: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
      { projectPath: 'D:\\empty', registered: false, sessionCount: 0, lastActivity: null },
    ]);

    const res = projects.unlistedProjects();
    assert.deepStrictEqual(res.projects.map(p => p.projectPath), ['D:\\unlisted'],
      'a listed project is shown anyway; one with no sessions has nothing to miss');
    assert.strictEqual(res.sessionCount, 2, 'and it says how many sessions are being withheld');
  } finally { t.cleanup(); }
});

test('#183: a project the user REMOVED is not offered back — until a session STARTED after the removal', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const removedAt = '2026-07-01T00:00:00.000Z';
    t.ctx.db.setProjectState('D:\\removed', { registered: 0, removedAt });
    t.setAdminRows([
      { projectPath: 'D:\\removed', registered: false, sessionCount: 5, lastActivity: '2026-06-01T00:00:00.000Z',
        lastStartedAt: '2026-06-01T00:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects, [],
      'the sessions that were already there when it was removed are exactly what the tombstone ignores');

    // One of those sessions writes again after the removal. The recency moves; the start does not (#575).
    t.setAdminRows([
      { projectPath: 'D:\\removed', registered: false, sessionCount: 5, lastActivity: '2026-07-05T00:00:00.000Z',
        lastStartedAt: '2026-06-01T00:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects, [],
      'a session that was already running is not an offer — the offer follows the same rule auto-add does');

    // Work BEGINS there again, after the removal.
    t.setAdminRows([
      { projectPath: 'D:\\removed', registered: false, sessionCount: 6, lastActivity: '2026-07-05T00:00:00.000Z',
        lastStartedAt: '2026-07-05T00:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects.map(p => p.projectPath), ['D:\\removed'],
      'a NEW session is a reason to offer it again — the same rule auto-add follows');
  } finally { t.cleanup(); }
});

// #579, and this one was MEASURED before it was fixed. The test above uses one string for the register
// and for the admin row, so it cannot see the defect: the admin row's spelling comes out of
// `deriveProjectPath` — the raw cwd the CLI wrote — while the register holds the spelling the user's act
// carried, and the two diverge without anything exotic happening. Driven against the real module, the
// offer handed the removed project straight back, while `registeredPathFor` resolved the very same path
// to the tombstoned row. The docstring four lines above `unlistedProjects` claimed the opposite.
//
// The mismatch is a trailing separator, which folds on every platform — `\` against `/` folds only on
// Windows, and this suite runs on Linux CI too.
test('#579: a tombstone under ANOTHER spelling still keeps the project out of the offer', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const registered = 'D:\\removed';
    const asScanned = registered + path.sep;
    t.ctx.db.setProjectState(registered, { registered: 0, removedAt: '2026-07-01T00:00:00.000Z' });

    t.setAdminRows([
      { projectPath: asScanned, registered: false, sessionCount: 5, lastActivity: '2026-06-01T00:00:00.000Z',
        lastStartedAt: '2026-06-01T00:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects, [],
      'the offer resolves the register row the way a WRITE to the register does');
    assert.strictEqual(projects.registeredPathFor(asScanned), registered,
      'and that is the row the write side was already reaching — the two agree now');

    // The #575 rule still holds through the mismatch: a session that BEGAN after the removal is an offer.
    t.setAdminRows([
      { projectPath: asScanned, registered: false, sessionCount: 6, lastActivity: '2026-07-05T00:00:00.000Z',
        lastStartedAt: '2026-07-05T00:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects.map(p => p.projectPath), [asScanned],
      'resolving the row correctly is not the same as ignoring what the row says');
  } finally { t.cleanup(); }
});

// --- a worktree is not a project to add (#583) -------------------------------------------------------
//
// A worktree is a project of its own (#147/#157), it is not registered and it has sessions — the exact
// shape the notice offers — so it was offered. In an agent-driven checkout that is most of the notice.
//
// The owner's decision is the hybrid, and the two halves need separate tests because they are separate
// behaviours: suppressed while the parent is listed, shown and labelled when it is not. The paths are
// spelled with backslashes on purpose — the pattern that answers this was forward-slash-only until #582,
// so a test that only spells POSIX paths would pass against the code that could not do it at all.

test('#757: a sibling worktree found in the same sweep as its project is not registered beside it', () => {
  const t = makeCtx();
  const root = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'sb-757-sync-'));
  try {
    const fsx = require('node:fs');
    const px = require('node:path');
    const project = px.join(root, 'proj');
    const worktree = px.join(project, 'feature-x');
    const gitdir = px.join(project, 'repo', '.git', 'worktrees', 'feature-x');
    fsx.mkdirSync(gitdir, { recursive: true });
    fsx.mkdirSync(worktree, { recursive: true });
    fsx.writeFileSync(px.join(worktree, '.git'), 'gitdir: ' + gitdir + '\n');
    t.setCachedRows([
      { sessionId: 's1', projectPath: project, modified: '2026-07-01T00:00:00.000Z' },
      { sessionId: 's2', projectPath: worktree, modified: '2026-07-02T00:00:00.000Z' },
    ]);
    projects.setProjectAutoAdd(true);
    projects.syncRegistry();
    assert.strictEqual(t.state(project).registered, 1, 'the project goes on the list');
    assert.strictEqual(t.state(worktree), null, 'its checkout does not — it waits for the project and is a sub-unit of it');
    assert.strictEqual(require('../src/shared/worktree-path').worktreeRootOf(worktree), project);
  } finally {
    t.cleanup();
    require('../src/shared/worktree-path').setKnownWorktrees([]);
    require('node:fs').rmSync(root, { recursive: true, force: true });
  }
});

test('#757: with its project removed, a remembered worktree is still not registered by discovery', () => {
  const t = makeCtx();
  const fsx = require('node:fs');
  const px = require('node:path');
  const root = fsx.mkdtempSync(px.join(require('node:os').tmpdir(), 'sb-757-rm-'));
  try {
    const project = px.join(root, 'proj');
    const worktree = px.join(project, 'feature-r');
    const gitdir = px.join(project, 'repo', '.git', 'worktrees', 'feature-r');
    fsx.mkdirSync(gitdir, { recursive: true });
    fsx.mkdirSync(worktree, { recursive: true });
    fsx.writeFileSync(px.join(worktree, '.git'), 'gitdir: ' + gitdir + '\n');
    t.setCachedRows([
      { sessionId: 's1', projectPath: project, modified: '2026-07-01T00:00:00.000Z' },
      { sessionId: 's2', projectPath: worktree, modified: '2026-07-02T00:00:00.000Z' },
    ]);
    projects.setProjectAutoAdd(true);
    projects.syncRegistry();                                     // recognised, nested under the project
    t.ctx.db.setProjectState(project, { registered: 0, removedAt: '2026-07-03T00:00:00.000Z' });
    projects.syncRegistry();                                     // the project is gone from the list
    assert.strictEqual(t.state(worktree), null, 'listed now, it would stay a project after its project returns');
  } finally {
    t.cleanup();
    require('../src/shared/worktree-path').setKnownWorktrees([]);
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

test('#757: a removed project whose folder is gone keeps the offer it had', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    t.ctx.db.setProjectState('D:\\removed-once', { removedAt: '2026-06-01T00:00:00.000Z' });
    t.setAdminRows([
      { projectPath: 'D:\\removed-once', registered: false, missing: true, sessionCount: 1,
        lastActivity: '2026-07-01T10:00:00.000Z', lastStartedAt: '2026-07-01T09:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects.map(p => p.projectPath), ['D:\\removed-once'],
      'only a folder that was never on the list is held back');
  } finally { t.cleanup(); }
});

test('#757: a folder that does not exist is not offered as a project to add', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    t.setAdminRows([
      { projectPath: 'D:\\gone-checkout', registered: false, missing: true, sessionCount: 3, lastActivity: '2026-07-01T10:00:00.000Z' },
      { projectPath: 'D:\\still-here', registered: false, missing: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);
    const res = projects.unlistedProjects();
    assert.deepStrictEqual(res.projects.map(p => p.projectPath), ['D:\\still-here'],
      'adding a missing folder would register a missing project — deleted checkouts and test leftovers piled up here');
    assert.strictEqual(res.sessionCount, 2);
  } finally { t.cleanup(); }
});

test('#583: a worktree of a LISTED project is not offered as a project to add', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const parent = 'D:\\parent-repo';
    const worktree = parent + '\\.claude\\worktrees\\agent-one';
    t.ctx.db.setProjectState(parent, { registered: 1 });
    t.setAdminRows([
      { projectPath: parent, registered: true, sessionCount: 4, lastActivity: '2026-07-01T10:00:00.000Z' },
      { projectPath: worktree, registered: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    const res = projects.unlistedProjects();
    assert.deepStrictEqual(res.projects, [],
      'the sidebar already shows it nested under the parent — offering it here offers a second row for it');
    assert.strictEqual(res.sessionCount, 0, 'and its sessions are not counted as withheld, because they are not');
  } finally { t.cleanup(); }
});

// The gap between "on the list" and "on screen", and it is not a corner: the sidebar draws a project only
// when `registry.isVisible` says so, and auto-hide takes a parent whose only work happens inside its
// worktrees — the parent's own recency never moves. Suppressing here on `registered` alone would leave
// such a worktree in no surface at all, which is the outcome this issue's decision ruled out.
for (const [flag, why] of [['hidden', 'the user hid the parent, which was never a statement about the worktree'],
  ['autoHidden', 'the machine hid the parent for staleness while the worktree was busy']]) {
  test(`#583: a parent that is listed but ${flag} does not suppress its worktree`, () => {
    const t = makeCtx({ global: { projectAutoAdd: false } });
    try {
      const parent = 'D:\\parent-repo';
      const worktree = parent + '\\.claude\\worktrees\\agent-four';
      t.ctx.db.setProjectState(parent, { registered: 1, [flag]: 1 });
      t.setAdminRows([
        { projectPath: worktree, registered: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
      ]);

      const res = projects.unlistedProjects();
      assert.deepStrictEqual(res.projects.map(p => p.projectPath), [worktree],
        `the parent draws no header, so there is nothing to nest under — ${why}`);
      assert.strictEqual(res.projects[0].worktreeOf, parent, 'and it still says whose worktree it is');
    } finally { t.cleanup(); }
  });
}

test('#583: a worktree whose parent is NOT listed is still shown, and says whose worktree it is', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const parent = 'D:\\parent-repo';
    const worktree = parent + '\\.worktrees\\agent-two';
    t.setAdminRows([
      { projectPath: worktree, registered: false, sessionCount: 3, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    const res = projects.unlistedProjects();
    assert.deepStrictEqual(res.projects.map(p => p.projectPath), [worktree],
      'leaving it out would remove the one surface that says this checkout exists at all');
    assert.strictEqual(res.projects[0].worktreeOf, parent,
      'the label is what stops it reading as an unrelated project');
  } finally { t.cleanup(); }
});

test('#583: an ordinary project carries no worktree label', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    t.setAdminRows([
      { projectPath: 'D:\\ordinary', registered: false, sessionCount: 1, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);
    assert.strictEqual(projects.unlistedProjects().projects[0].worktreeOf, null,
      'the notice has one kind of row until a worktree puts a second one in it');
  } finally { t.cleanup(); }
});

test('#583: a worktree suppressed for a parent listed under ANOTHER spelling stays suppressed', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    // The register holds the spelling the user's act carried; the admin row holds the CLI's raw cwd, and
    // a trailing separator is enough to make them differ (#579). The suppression asks through the same
    // lookup, so it must survive that too.
    const registeredParent = 'D:\\parent-repo';
    const worktree = registeredParent + path.sep + '.claude-worktrees' + path.sep + 'agent-three';
    t.ctx.db.setProjectState(registeredParent + path.sep, { registered: 1 });
    t.setAdminRows([
      { projectPath: worktree, registered: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);
    assert.deepStrictEqual(projects.unlistedProjects().projects, [],
      'the parent is on the list — which spelling it was added under is not the user\'s problem');
  } finally { t.cleanup(); }
});

// --- the same-path key is about the REAL path (#563) ---
//
// `samePathKey` decides which store folders belong to a project: whether a tombstone may be laid, which
// folders a refresh reindexes, whether a remap has anything left to move. It compared strings, so a
// project reached through a junction, a symlink or a `subst` drive answered "different directory" about
// its own folders — the sessions on disk went unseen and the project was pruned out from under them.
//
// The link is a real one. A fixture that only looks like a link passes the string compare too, which is
// how this survived four fixes of the same shape elsewhere.
test('a store folder recorded under a linked spelling still belongs to the project (#563)', () => {
  const t = makeCtx();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'proj-link-')));
  try {
    const realProject = path.join(root, 'work');
    fs.mkdirSync(realProject);
    const viaLink = path.join(root, 'work-link');
    try { fs.symlinkSync(realProject, viaLink, process.platform === 'win32' ? 'junction' : 'dir'); } catch {
      assert.fail('could not create a link on this platform — that IS the case under test, so it is not skipped silently');
    }

    // A folder from an older encoding, whose recorded cwd is the LINKED spelling. It really is on disk,
    // which is the other half of the check.
    const folder = 'a-legacy-folder-name';
    fs.mkdirSync(path.join(t.store, folder));
    t.setFolderMeta(folder, viaLink);

    assert.strictEqual(projects.projectHasSessionsOnDisk(realProject), true,
      'one directory: the folder recorded under the other spelling is still this project\'s');

    // The guard against over-merging: a genuinely different directory must not claim it.
    assert.strictEqual(projects.projectHasSessionsOnDisk(path.join(root, 'unrelated')), false);
  } finally { t.cleanup(); fs.rmSync(root, { recursive: true, force: true }); }
});

// --- a worktree is a sub-unit of its project, not a project beside it ------------------------------

const WT_PROJECT = 'D:\\repo';
const WT_PATH = WT_PROJECT + '\\.claude\\worktrees\\wt1';

test('discovery puts the project on the list and its worktree not', () => {
  const t = makeCtx();
  try {
    t.setCachedRows([
      { sessionId: 'p1', projectPath: WT_PROJECT, modified: '2026-07-01T00:00:00.000Z' },
      { sessionId: 'w1', projectPath: WT_PATH, modified: '2026-07-01T00:00:00.000Z' },
    ]);
    projects.setProjectAutoAdd(true);
    projects.syncRegistry();

    assert.strictEqual(t.state(WT_PROJECT).registered, 1);
    assert.strictEqual(t.state(WT_PATH), null,
      'a worktree exists for an afternoon and belongs to a project — the register is not where it goes');
  } finally { t.cleanup(); }
});

test('a worktree the USER adds is still added', () => {
  const t = makeCtx();
  try {
    projects.ensureProjectAdded(WT_PATH);
    assert.strictEqual(t.state(WT_PATH).registered, 1,
      'only discovery is refused; what the user puts on their own list is theirs');
  } finally { t.cleanup(); }
});

test('the sweep reads a worktree\'s activity as its project\'s', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([
      { projectPath: WT_PROJECT, registered: true, lastActivity: new Date(Date.now() - 60 * 86400000).toISOString() },
      { projectPath: WT_PATH, worktreeRoot: WT_PROJECT, lastActivity: new Date(Date.now() - 86400000).toISOString() },
    ]);
    projects.applyAutoHide(true);

    assert.strictEqual(t.autoHidden.has(WT_PROJECT), false,
      'a project whose work all happens inside its worktrees never touches its own recency, and hiding'
      + ' it now hides them too');
  } finally { t.cleanup(); }
});

test('the sweep does not judge a worktree on its own', () => {
  const t = makeCtx({ autoHideDays: 30 });
  try {
    t.setAdminRows([
      { projectPath: WT_PROJECT, registered: true, lastActivity: new Date().toISOString() },
      { projectPath: WT_PATH, worktreeRoot: WT_PROJECT, registered: true,
        lastActivity: new Date(Date.now() - 60 * 86400000).toISOString() },
    ]);
    projects.applyAutoHide(true);

    assert.strictEqual(t.autoHidden.has(WT_PATH), false,
      'it is shown and hidden with its project — a flag of its own would be a second answer');
  } finally { t.cleanup(); }
});

test('a worktree can be hidden, and unhiding it does not put it on the list', () => {
  const t = makeCtx();
  try {
    // The button used to open a confirmation dialog and then do nothing at all: hideProject refuses a
    // path that is not on the list, and the renderer threw the answer away.
    assert.deepStrictEqual(projects.hideProject(WT_PATH), { ok: true });
    assert.strictEqual(t.state(WT_PATH).hidden, 1);
    assert.ok(!t.state(WT_PATH).registered, 'hidden without being on the list — the one shape that may');

    projects.unhideProject(WT_PATH);
    assert.strictEqual(t.state(WT_PATH).hidden, 0);
    assert.ok(!t.state(WT_PATH).registered,
      'an unhide that registered it would hand it the row the model says it has not got');
  } finally { t.cleanup(); }
});

// #586 — a worktree created inside a worktree. The notice used to ask the IMMEDIATE parent, which for one
// of these is another worktree: a worktree carries no registration, so the lookup answered "not visible"
// whatever the project was doing, and the offer stood even while the project was on screen with the
// checkout nested under it. Both halves of the question resolve to the project now — the same row the
// sidebar attaches this one to.
const NESTED_PARENT = 'D:\\parent-repo';
const NESTED_MIDDLE = NESTED_PARENT + '\\.claude\\worktrees\\agent-one';
const NESTED_WT = NESTED_MIDDLE + '\\.worktrees\\hotfix-one';

test('#586: a nested worktree of a LISTED project is not offered either', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    t.ctx.db.setProjectState(NESTED_PARENT, { registered: 1 });
    t.setAdminRows([
      { projectPath: NESTED_PARENT, registered: true, sessionCount: 4, lastActivity: '2026-07-01T10:00:00.000Z' },
      { projectPath: NESTED_WT, registered: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    assert.deepStrictEqual(projects.unlistedProjects().projects, [],
      'the sidebar draws it under the project (#586), so the notice would be offering a second row for it');
  } finally { t.cleanup(); }
});

test('#586: a nested worktree whose project is not listed names the PROJECT, not the worktree above it', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    t.setAdminRows([
      { projectPath: NESTED_WT, registered: false, sessionCount: 3, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    const res = projects.unlistedProjects();
    assert.deepStrictEqual(res.projects.map(p => p.projectPath), [NESTED_WT]);
    assert.strictEqual(res.projects[0].worktreeOf, NESTED_PARENT,
      'naming the middle worktree would name a directory the user has never been offered and would not ' +
      'recognise — the project is the row the sidebar nests this one under');
  } finally { t.cleanup(); }
});

// #599 — the notice is the surface of last resort, and it was offering back the one thing the user had
// explicitly taken away. A worktree carries `hidden` without `registered`, which is the shape the
// registered filter above cannot see.

test('#599: a worktree the user hid is not offered as a project to add', () => {
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const parent = 'D:\\parent-repo';
    const worktree = parent + '\\.claude\\worktrees\\agent-hidden';
    // The parent is not visible, so #583's suppression does NOT fire — without the hide check this row
    // is offered, and the test would prove nothing if the parent were listed.
    t.ctx.db.setProjectState(worktree, { hidden: 1 });
    t.setAdminRows([
      { projectPath: worktree, registered: false, hidden: true, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    assert.deepStrictEqual(projects.unlistedProjects().projects, [],
      'adding it would register the row the model says a worktree has not got, and it contradicts the ' +
      'click that hid it');
  } finally { t.cleanup(); }
});

test('#599: a worktree that is NOT hidden is still offered', () => {
  // The control. Without it, a filter that dropped every worktree would pass the test above.
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const parent = 'D:\\parent-repo';
    const worktree = parent + '\\.claude\\worktrees\\agent-shown';
    t.setAdminRows([
      { projectPath: worktree, registered: false, hidden: false, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    assert.deepStrictEqual(projects.unlistedProjects().projects.map(p => p.projectPath), [worktree]);
  } finally { t.cleanup(); }
});

test('#599: an autoHidden row is still offered — the sweep judges no worktree on its own', () => {
  // `hidden` is a statement by the user; `autoHidden` on a worktree row is a leftover from before the
  // sweep folded a worktree's activity into its project, and no statement by anyone.
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const parent = 'D:\\parent-repo';
    const worktree = parent + '\\.claude\\worktrees\\agent-stale';
    t.setAdminRows([
      { projectPath: worktree, registered: false, hidden: false, autoHidden: true, sessionCount: 2, lastActivity: '2026-07-02T10:00:00.000Z' },
    ]);

    assert.deepStrictEqual(projects.unlistedProjects().projects.map(p => p.projectPath), [worktree]);
  } finally { t.cleanup(); }
});

test('#599: the two hides are different questions — the parent\'s does not answer the worktree\'s', () => {
  // What #591 and #599 look like TOGETHER, which neither issue's own case covers: the parent is hidden
  // (so #583's suppression does not fire and the notice would name the worktree) AND the worktree carries
  // its own hide. The worktree's own flag wins. Written this way round because the #583 loop above already
  // pins the parent-hidden case on its own — a second copy of that would be a test that never fails.
  const t = makeCtx({ global: { projectAutoAdd: false } });
  try {
    const parent = 'D:\\parent-repo';
    const shown = parent + '\\.worktrees\\agent-shown-591';
    const hidden = parent + '\\.worktrees\\agent-hidden-591';
    t.ctx.db.setProjectState(parent, { registered: 1, hidden: 1 });
    t.ctx.db.setProjectState(hidden, { hidden: 1 });
    t.setAdminRows([
      { projectPath: shown, registered: false, sessionCount: 1, lastActivity: '2026-07-02T10:00:00.000Z' },
      { projectPath: hidden, registered: false, hidden: true, sessionCount: 1, lastActivity: '2026-07-02T11:00:00.000Z' },
    ]);

    const res = projects.unlistedProjects();
    assert.deepStrictEqual(res.projects.map(p => p.projectPath), [shown],
      'the parent being hidden keeps its worktrees in the notice (#591); the worktree\'s OWN hide takes ' +
      'that one out again (#599)');
    assert.strictEqual(res.projects[0].worktreeOf, parent);
  } finally { t.cleanup(); }
});

// The manager's Settings button, read as SOURCE for the same reason the #580 guard above is: this panel
// is a classic renderer script with no seam a `node --test` process can reach.
//
// On a worktree row that button opens the PROJECT's settings — `settingsQuery` resolves through
// `settingsOwnerPath` (#593) — which is correct and is still a control acting on a row other than the one
// it sits in. The title is the only thing that says so before the click, and the regression that will
// actually happen is somebody folding the two titles back into the one literal that was there before.
test('the manager names whose settings a worktree row opens', () => {
  const src = stripComments(fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'panels', 'projects-admin.js'), 'utf8'));

  const decl = src.indexOf('settingsTitle');
  assert.ok(decl !== -1, 'rowHtml still works out a title for the Settings button');
  const branch = src.slice(decl, src.indexOf('return `', decl));
  assert.match(branch, /isWorktree/,
    'and it still asks whether this row is a worktree');
  assert.match(branch, /parentName\(row\)/,
    'naming the parent through the same answer the `in <project>` cell gives, so the two cannot disagree');

  assert.match(src, /data-action="settings" title="\$\{escapeHtml\(settingsTitle\)\}"/,
    'the button carries that title, escaped — a display name is user input');
  // Rename sits beside it and must NOT be relabelled: it writes against the worktree's own key, because a
  // display name is identity and renaming a worktree must not rename its project (#586).
  assert.match(src, /data-action="rename" title="Rename \(display name\)"/,
    'Rename beside it still speaks for the row it sits in');
});

// Remove is not offered on a worktree row (source read, same reason as the two guards above).
//
// Measured against `removeProject` before it was taken away: the tombstone has no effect on a worktree
// (`resolveVisible` asks it only about `hidden`/`autoHidden`, and a removal clears both), the cached rows
// come back on the next cold scan, and the settings blob it deletes is the worktree's OWN display name —
// the one effect no rescan restores. The row returned within the sweep's floor wearing its path.
test('the manager does not offer Remove on a worktree row', () => {
  const src = stripComments(fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'panels', 'projects-admin.js'), 'utf8'));

  const decl = src.indexOf('const actions');
  assert.ok(decl !== -1, 'rowHtml still decides per row whether the danger action is drawn');
  const branch = src.slice(decl, src.indexOf('return `', decl));
  assert.match(branch, /isWorktree/, 'and it still decides that on whether the row is a worktree');
  assert.match(branch, /data-action="remove"/,
    'the button itself lives in that branch, so an unconditional one elsewhere fails the count below');

  // Exactly one occurrence, and it is the one inside the branch. A second — an unconditional button put
  // back into the row markup — is what this counts.
  const hits = src.match(/data-action="remove"/g) || [];
  assert.strictEqual(hits.length, 1, 'exactly one Remove button in the file, and it is the guarded one');
  assert.doesNotMatch(src, /<button data-action="remove"[\s\S]{0,200}<\/td>/,
    'and it is not written straight into the actions cell');
});

// --- #679: cleaning up the entries whose directory is gone ------------------------------------------

// A path that does not exist, under the temp directory so it is invented on every platform.
function gonePath(name) {
  return path.join(os.tmpdir(), `sb-gone-${process.pid}-${Date.now()}-${name}`);
}

test('#679: a missing worktree loses its history and config entry, gets no tombstone, and is forgotten', () => {
  const t = makeCtx();
  const parent = gonePath('parent');
  const worktree = path.join(parent, '.claude', 'worktrees', 'agent-a');
  try {
    withClaudeConfig({ [worktree]: { hasTrustDialogAccepted: true } }, () => {
      t.setCachedRows([{ sessionId: 'w1', folder: 'f', projectPath: worktree, filePath: 'x.jsonl', backendId: 'demo' }]);
      t.ctx.db.setSetting('project:' + worktree, { displayName: 'mine' });
      withFakeBackends(t, { demo: fakeBackend('demo', 'Demo', (files) => ({ removed: files.length })) });
      const notifiedBefore = t.calls.notified;

      const res = projects.cleanupMissing([{ projectPath: worktree, backendIds: ['demo'], configBackendIds: ['claude'] }]);
      assert.strictEqual(res.ok, true);
      const [r] = res.results;
      assert.strictEqual(r.ok, true, r.error);
      assert.strictEqual(r.removed, 1);
      assert.deepStrictEqual(r.configErrors, []);
      assert.strictEqual(r.stays, false, 'nothing is left that would bring it back');
      assert.strictEqual(t.state(worktree), null, 'no tombstone: a worktree is never removed that way');
      // `deleteProjectRefs` is what drops the `project:<path>` blob with its display name (db/project-refs.js).
      assert.ok(t.calls.prunedProjects.includes(worktree), 'the prune dropped its refs, display name included');
      assert.strictEqual(t.calls.notified - notifiedBefore, 1, 'one push for the whole act');
    });
  } finally { t.cleanup(); }
});

test('#679: a missing top-level project with its history kept is removed with a tombstone and says it can come back', () => {
  const t = makeCtx();
  const projectPath = gonePath('drive');
  try {
    withClaudeConfig({}, () => {
      // Its transcript is in the store, not on the drive that is gone.
      const folder = encodeProjectPath(projectPath);
      fs.mkdirSync(path.join(t.store, folder), { recursive: true });
      fs.writeFileSync(path.join(t.store, folder, 'p1.jsonl'), JSON.stringify({ type: 'user', cwd: projectPath }) + '\n');
      t.ctx.db.setProjectState(projectPath, { registered: 1 });
      t.setCachedRows([{ sessionId: 'p1', folder, projectPath, backendId: 'claude' }]);
      const res = projects.cleanupMissing([{ projectPath, backendIds: [], configBackendIds: [] }]);
      const [r] = res.results;
      assert.strictEqual(r.ok, true, r.error);
      assert.ok(t.state(projectPath).removedAt, 'removed the way the Remove dialog removes, tombstone kept');
      assert.strictEqual(t.state(projectPath).registered, 0);
      assert.strictEqual(r.stays, true, 'its kept history can bring it back with a new session');
    });
  } finally { t.cleanup(); }
});

test('#679: an entry that exists again, runs a session or fails its delete is skipped, and the rest go on', () => {
  const t = makeCtx();
  const present = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-present-'));
  const running = path.join(gonePath('p'), '.claude', 'worktrees', 'agent-run');
  const failing = path.join(gonePath('q'), '.claude', 'worktrees', 'agent-fail');
  const fine = path.join(gonePath('r'), '.claude', 'worktrees', 'agent-ok');
  // Transcripts that exist, so the delete is really asked — a row without one is dropped before it (below).
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-transcripts-'));
  const failFile = path.join(files, 'f.jsonl');
  const okFile = path.join(files, 'o.jsonl');
  fs.writeFileSync(failFile, '{}\n');
  fs.writeFileSync(okFile, '{}\n');
  try {
    t.setCachedRows([
      { sessionId: 'f1', folder: 'f', projectPath: failing, filePath: failFile, backendId: 'empty' },
      { sessionId: 'o1', folder: 'f', projectPath: fine, filePath: okFile, backendId: 'demo' },
    ]);
    withFakeBackends(t, {
      empty: fakeBackend('empty', 'Empty', () => ({ removed: 0 })),
      demo: fakeBackend('demo', 'Demo', (files) => ({ removed: files.length })),
    });
    t.ctx.activeSessions.set('s1', { exited: false, projectPath: running });

    const res = withClaudeConfig({}, () => projects.cleanupMissing([
      { projectPath: present, backendIds: [], configBackendIds: [] },
      { projectPath: running, backendIds: [], configBackendIds: [] },
      { projectPath: failing, backendIds: ['empty'], configBackendIds: [] },
      { projectPath: fine, backendIds: ['demo'], configBackendIds: [] },
    ]));
    const byPath = new Map(res.results.map(r => [r.projectPath, r]));
    assert.match(byPath.get(present).error, /exists again/);
    assert.match(byPath.get(running).error, /running/);
    assert.match(byPath.get(failing).error, /Empty/, 'a delete that removed nothing stops that entry (#580)');
    assert.strictEqual(byPath.get(fine).ok, true, 'and the next entry still runs');
    assert.deepStrictEqual(t.calls.deletedSessions, ['o1']);
  } finally {
    t.cleanup();
    fs.rmSync(present, { recursive: true, force: true });
    fs.rmSync(files, { recursive: true, force: true });
  }
});

// Measured in the demo: a store folder deleted by hand left its rows in the cache through rescans, and the
// delete answered "nothing was removed" for them, which stopped the entry — a row no act could clear.
test('#679: rows whose transcript is already gone are dropped, and the entry is cleaned up', () => {
  const t = makeCtx();
  const wt = path.join(gonePath('stale'), '.claude', 'worktrees', 'agent-stale');
  let asked = 0;
  try {
    t.setCachedRows([{ sessionId: 's1', folder: 'f', projectPath: wt, filePath: path.join(gonePath('nofile'), 's1.jsonl'), backendId: 'empty' }]);
    withFakeBackends(t, { empty: fakeBackend('empty', 'Empty', () => { asked++; return { removed: 0 }; }) });
    const res = withClaudeConfig({}, () => projects.cleanupMissing([{ projectPath: wt, backendIds: ['empty'], configBackendIds: [] }]));
    const [r] = res.results;
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.removed, 1, 'the stale row counts as removed');
    assert.strictEqual(asked, 0, 'the backend is not asked to delete a file that is not there');
    assert.deepStrictEqual(t.calls.deletedSessions, ['s1']);
    assert.deepStrictEqual(t.calls.deletedChangesState, ['s1'], 'the change-tracking user state goes with a deliberate cleanup (#870)');
  } finally { t.cleanup(); }
});

test('#679: the missing list holds only entries whose directory is gone, and flags the worktrees', () => {
  const t = makeCtx();
  const present = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-present-'));
  const gone = gonePath('top');
  const wt = path.join(gonePath('top2'), '.claude', 'worktrees', 'agent-b');
  try {
    t.setAdminRows([
      { projectPath: present, missing: false, registered: true },
      { projectPath: gone, missing: true, registered: true },
      { projectPath: wt, missing: true, registered: false, worktreeRoot: path.dirname(path.dirname(path.dirname(wt))) },
    ]);
    t.setCachedRows([{ sessionId: 'w', folder: 'f', projectPath: wt, backendId: 'claude' }]);
    // An isolated Claude config: the manager folds in every project a backend's own config knows, and the
    // machine running the suite has its own.
    withClaudeConfig({ [gone]: { hasTrustDialogAccepted: true } }, () => {
      const res = projects.missingProjects();
      assert.strictEqual(res.ok, true, res.error);
      assert.deepStrictEqual(res.entries.map(e => [e.projectPath, e.worktree]), [[gone, false], [wt, true]]);
      const w = res.entries.find(e => e.worktree);
      assert.deepStrictEqual(w.history.map(h => [h.id, h.sessions]), [['claude', 1]]);
      assert.deepStrictEqual(res.entries.find(e => !e.worktree).config.map(c => c.id), ['claude'], 'the config entry is offered');
    });
  } finally {
    t.cleanup();
    fs.rmSync(present, { recursive: true, force: true });
  }
});

test('#679 F5: adding a directory that is gone says what to do, instead of an errno', () => {
  const t = makeCtx();
  try {
    assert.match(projects.addProject(gonePath('x')).error, /no longer exists/);
  } finally { t.cleanup(); }
});

// Verifier finding on #679: a config removal prunes, and after `removeProject` purged the rows a project whose
// Codex or Pi history was kept read as gone — the prune took its tombstone and the next scan brought it back.
test('#679: a missing project whose history was kept keeps its tombstone even when its config entry goes', () => {
  const t = makeCtx();
  const projectPath = gonePath('kept');
  try {
    withClaudeConfig({ [projectPath]: { hasTrustDialogAccepted: true } }, () => {
      t.ctx.db.setProjectState(projectPath, { registered: 1 });
      t.setCachedRows([{ sessionId: 'c1', folder: 'f', projectPath, backendId: 'codex', filePath: 'x.jsonl' }]);
      const res = projects.cleanupMissing([{ projectPath, backendIds: [], configBackendIds: ['claude'] }]);
      const [r] = res.results;
      assert.strictEqual(r.ok, true, r.error);
      assert.ok(t.state(projectPath) && t.state(projectPath).removedAt, 'the tombstone survived the config removal');
      assert.strictEqual(r.stays, true);
      assert.ok(!('repoRoot' in r), 'the internal repository key does not reach the renderer');
    });
  } finally { t.cleanup(); }
});

// Verifier finding on #679: a missing worktree sits inside a PRESENT project's group, so the click branch that
// named only `.project-group.missing` let its rows through to `openSession`. A wiring guard over the source; the
// behaviour (a click reads the transcript and starts nothing, #902) is clicked in test/sidebar-task-row-vm.test.js.
test('#679: the sidebar click branch for a missing folder covers a missing worktree too', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'shell', 'sidebar-events.js'), 'utf8'));
  assert.match(src, /const MISSING = '\.project-group\.missing, \.worktree-group\.missing';/);
  assert.match(src, /if \(sessionUnderMissingFolder\(sessionEl\)\) \{/);
});
