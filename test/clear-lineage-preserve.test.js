'use strict';
// #272: a scan of a whole folder must not drop a SOFT /clear lineage.
//
// resolveLineage can rebuild a fork link from the jsonl (forkedFrom) but NOT a /clear link (no on-disk parent). The cold scan used to
// wipe the folder's rows and insert them again, which lost it on every restart. Since #951 it updates the rows in place and deletes only
// what it did not find, and the upsert keeps a recorded link. The REAL stores run here on a database in memory (`./connection` is
// replaced before they load), because the rule is in the SQL.
const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
const connection = require.resolve('../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../src/db/schema').applySchema(db);
require('../src/db/migrations').runMigrations(db);
const sessions = require('../src/db/session-store');
const iw = require('../src/index/index-writes');

iw.init({ getMainWindow: () => null, log: { info() {} }, db: { ...sessions, getMeta: () => null, setName() {}, getProjectMeta: () => null } });

// backendId with no registered descriptor → resolveLineage is never called, exactly the /clear case (the scan cannot rebuild
// the link). Keeps the test independent of any real backend format.
const S = (sessionId, extra) => ({ sessionId, folder: 'f1', backendId: 'no-such-backend-xyz', summary: '', ...extra });
const linkOf = (id) => { const r = sessions.getCachedSession(id); return r && [r.lineageParentId, r.lineageKind]; };

test.beforeEach(() => { db.exec('DELETE FROM session_cache'); });

test('#272: a scan keeps the /clear link that was recorded live, and invents none', () => {
  sessions.setSessionLineage('child', 'f1', 'parent');
  iw.applyIndexResults({ sessions: [S('child'), S('other')] });
  assert.deepEqual(linkOf('child'), ['parent', 'clear']);
  assert.deepEqual(linkOf('other'), [null, null]);
});

test('a scan keeps the backend a session was launched with, which the transcript does not name', () => {
  iw.applyIndexResults({ sessions: [S('templated', { backendId: 'a-template' })] });
  iw.applyIndexResults({ sessions: [S('templated', { backendId: undefined })] });
  assert.equal(sessions.getCachedSession('templated').backendId, 'a-template');
});

test('#272: a fork link from the transcript wins over a stale clear link', () => {
  sessions.setSessionLineage('child', 'f1', 'stale-clear-parent');
  iw.applyIndexResults({ sessions: [S('child', { backendId: 'claude', forkedFrom: 'fork-parent' })] });
  assert.deepEqual(linkOf('child'), ['fork-parent', 'fork']);
});

test('#272: a session the scan did not find goes, and its link with it', () => {
  sessions.setSessionLineage('gone', 'f1', 'parent');
  iw.applyIndexResults({ sessions: [S('other')], deleteIds: ['gone'] });
  assert.equal(linkOf('gone'), null);
  assert.deepEqual(linkOf('other'), [null, null]);
});
