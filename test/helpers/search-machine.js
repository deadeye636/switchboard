'use strict';
// #951 T7: a machine with its stores on disk, an empty database and the app's index running over both. The REAL stores (on a database in memory,
// `./connection` is replaced before they load), the real sink, the real client and the real scans over transcripts in a temp folder. Only the
// thread is missing: a request goes to the worker's own handlers, and its messages come back cloned, one event-loop turn later.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
const connection = require.resolve('../../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../../src/db/schema').applySchema(db);
require('../../src/db/migrations').runMigrations(db);
const sessions = require('../../src/db/session-store');
const turns = require('../../src/db/search-turn-store');
const plans = require('../../src/db/search-store');
const meta = require('../../src/db/meta-store');
const changes = require('../../src/db/changes-store');
const { createTurnIndexRepair } = require('../../src/db/search-index-repair');
const { createSearchRepair } = require('../../src/app/search-repair');
const sessionCache = require('../../src/index/session-cache');
const indexWrites = require('../../src/index/index-writes');
const client = require('../../src/index/index-worker-client');
const storeIndexer = require('../../src/backends/claude/store-indexer');
const claudeParse = require('../../src/backends/claude/folder-parse');
const claudeReader = require('../../src/backends/claude/session-reader');
const parse = require('../../src/backends/parse');
const backends = require('../../src/backends');
const codex = require('../../src/backends/codex');
const pi = require('../../src/backends/pi');
const sessionBackends = require('../../src/session/session-backends');
const { handleReconcile, handleFile } = require('../../src/workers/index-worker');
const { encodeProjectPath } = require('../../src/session/encode-project-path');

const VERSION = backends.get('claude').PARSER_SCHEMA_VERSION;
const repair = createTurnIndexRepair(db);
const j = JSON.stringify;
const uuid = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const said = (cwd, role, text, extra) => j({ type: role, cwd, timestamp: '2026-01-01T10:00:00.000Z', message: { role, content: [{ type: 'text', text }, ...(extra || [])] } });
const find = (query, limit) => plans.searchByType('session', query, limit).map((h) => h.id).sort();
const rowOf = (id) => sessions.getCachedSession(id);
const nextTurn = () => new Promise((done) => setImmediate(done));
// Text without repetition, so that every phrase is in one place.
const words = (tag, chars) => { let s = ''; for (let i = 0; s.length < chars; i++) s += `${tag}${i.toString(36)} `; return s.slice(0, chars); };

const roots = [];
test.after(() => { client._setTransport(null); codex.setHome(null); pi.setRoot(null); for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** A machine: its stores on disk, an empty database, and the app running over both. */
function machine({ enabled = {} } = {}) {
  db.exec('DELETE FROM search_session; DELETE FROM search_turn; DELETE FROM search_turn_text; DELETE FROM session_cache; DELETE FROM cache_meta; DELETE FROM session_meta; DELETE FROM project_meta;');
  repair.clean(true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-switch-'));
  roots.push(root);
  const m = { root, store: path.join(root, 'claude'), quitting: false, posts: [], warned: [], unread: [], cwd: path.join(root, 'demo') };
  fs.mkdirSync(m.cwd, { recursive: true });
  fs.mkdirSync(m.store, { recursive: true });
  m.folder = encodeProjectPath(m.cwd);
  codex.setHome(path.join(root, 'codex'));
  pi.setRoot(path.join(root, 'pi'));
  backends.init({ getGlobalSettings: () => ({ backendEnabled: { hermes: false, agy: false, codex: false, pi: false, ...enabled } }) });
  sessionBackends._configureForTests({ filePath: path.join(root, 'session-backends.json') });
  m.launch = (over = {}) => {
    m.quitting = false;
    // A new process: nothing is remembered but the database.
    for (const memo of [claudeParse._fileReadState, parse._axisBReadState, parse._dbReadState]) memo.clear();
    storeIndexer.terminateScanWorker();
    client.terminate();
    storeIndexer.releaseHandedOver(storeIndexer.handedOverSnapshot());
    const log = { info() {}, debug() {}, silly() {}, warn: (l) => m.warned.push(l) };
    const store = {
      ...sessions, ...changes, getMeta: meta.getMeta, getAllMeta: meta.getAllMeta, setName: meta.setName, getProjectMeta: meta.getProjectMeta,
      getProjectStates: meta.getProjectStates, getProjectTombstones: meta.getProjectTombstones,
      applyTurnReports: turns.applyTurnReports, markTurnsStale: turns.markTurnsStale, getTurnSession: turns.getTurnSession, deleteSearchSession: turns.deleteTurnSession, ...over,
    };
    sessionCache.init({
      PROJECTS_DIR: m.store, activeSessions: new Map(), getMainWindow: () => null, log, db: store,
      onFolderWaiting: () => { m.asked = (m.asked || 0) + 1; },
      onTurnsMissed: (rows) => client.readInFull(rows), onTurnsUnread: (id) => m.unread.push([id, rowOf(id).parserVersion]),
    });
    client.init({ PROJECTS_DIR: m.store, log, db: store, isAppQuitting: () => m.quitting });
    client._setTransport((msg) => {
      m.posts.push(msg);
      setImmediate(() => {
        const send = (reply) => client._deliverReply(structuredClone(reply));
        if (msg.type === 'file' || msg.type === 'immediate') send(handleFile(msg));
        else send(handleReconcile(msg, msg.type, send));
      });
    });
    return m;
  };
  m.write = (name, lines, folder = m.folder) => {
    const file = path.join(m.store, folder, `${name}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
    return file;
  };
  m.settle = async () => { for (let calm = 0; calm < 6;) { calm = client._pendingSize() ? 0 : calm + 1; await nextTurn(); } };
  m.sweep = async (over) => { client.postReconcile(over); await m.settle(); };
  m.append = async (file, ...lines) => {
    fs.appendFileSync(file, lines.map((l) => `${l}\n`).join(''));
    client.postFile(m.folder, path.relative(m.store, file));
    await m.settle();
  };
  m.stamp = (folder = m.folder) => sessions.getFolderMeta(folder)?.indexMtimeMs;
  return m.launch();
}
const readAgain = (m) => m.posts.filter((p) => p.forceChanges).length;
async function healthy() {
  await createSearchRepair({ repair, pause: async () => {}, log: { info() {}, warn(l) { throw new Error(l); } } }).run({ merge: false });
  db.prepare("INSERT INTO search_turn_fts(search_turn_fts, rank) VALUES('integrity-check', 1)").run();
  assert.deepEqual(repair.inspect(), { indexWithoutText: 0, textWithoutEntry: 0, entryWithoutText: 0, notIndexed: 0 });
}

module.exports = {
  db, sessions, turns, plans, meta, repair, createSearchRepair, sessionCache, indexWrites, client, storeIndexer, claudeParse, claudeReader, parse, backends, codex, pi, handleReconcile, handleFile, encodeProjectPath, VERSION, j, uuid, said, find, rowOf, nextTurn, words, machine, readAgain, healthy,
};
