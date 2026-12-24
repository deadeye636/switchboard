#!/usr/bin/env node
'use strict';

// How large and how fast is a search index that holds whole sessions, one entry per turn (#951)? Reads the Claude, Codex
// and Pi transcripts, builds prototype indexes from them and times queries and appends. It also measures the app's own
// database, on a copy. Hermes and agy keep their sessions in databases and are covered by `check` alone.
//
//   node scripts/measure-search-index.js <command> --out=<dir> [options]      (no argument prints the commands)
//
// Usual order: extract, summary, build, query, append, clean. `size` adds the app's index of today, `check` compares two
// ways of reading turns. `fill` builds the index of the REAL store module from the parsers' reports; `query` and `append` measure it
// as `--index=store`. `upgrade` runs the app's own scans over a copy of a database, as the first launch after an update does.
//
// THE OUTPUT FOLDER HOLDS TRANSCRIPT TEXT. The extract and the indexes contain what you and the agent wrote, so --out is
// required and refused inside a git checkout, an app data folder or a CLI's store. `clean` removes the files this script
// creates there (FILES below) and nothing else. What is PRINTED is counts, sizes and times: no term, text, title or
// path, and an unexpected error prints its code and the line in this script, not its message.
//
// Transcripts are only read. A database is measured on a copy made with SQLite's backup API from a read-only
// connection. Such a connection creates `-wal` and `-shm` files when they are missing, that is when the app is closed;
// then the files are copied instead, so nothing is left in the data folder. (With the app running, or killed with its `-shm`
// left behind, SQLite writes its reader marks into that `-shm`, as for every reader; the database and the `-wal` stay as they are.)
//
// Runs under plain Node and under Electron-as-node (ELECTRON_RUN_AS_NODE=1); better-sqlite3 loaded in both when this was
// written. SQLite is the same build either way. `extract` uses two processes, everything else one.
//
// Store roots follow the app: SWITCHBOARD_STORE_<BACKEND>, else the CLI's default home (CODEX_HOME and
// PI_CODING_AGENT_SESSION_DIR as the CLIs read them).
//
// The prototype is one text row per turn in an external-content trigram table. It has no title rows and does not split
// long turns, so its numbers are a baseline for the real store module, not a measurement of it.
//
// `store` runs the app's own `src/db/db.js` on a database in a folder of its own under --out. One process opens one such folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const { isAtOrInside, realPathish } = require('../src/app/path-containment');
const { buildFtsMatch, excerptAround, FTS_QUERY_MAX_CHARS } = require('../src/db/search-query-util');
const claudeView = require('../src/backends/claude/transcript-view');
const { opensTurn } = require('../src/session/turn-view');
const claudeReader = require('../src/backends/claude/session-reader');
const codexParser = require('../src/backends/codex/parser');
const piParser = require('../src/backends/pi/parser');
const agyParser = require('../src/backends/agy/parser');
const agyBackend = require('../src/backends/agy');
const hermesReader = require('../src/backends/hermes/reader');
const { hermesHome } = hermesReader;

const REPO = path.join(__dirname, '..');
const BACKENDS = ['claude', 'codex', 'pi'];
const SHARDS = [0, 1];
const PROGRESS_MS = 10000;
const CHECK_BUDGET_MS = 45000;

// Everything this script ever creates in --out. `clean` works from this list, so a new file belongs here.
const FILES = {
  extract: (shard) => `search-measure-extract-${shard}.db`,
  index: (name) => `search-measure-index-${name}.db`,
  appCopy: 'search-measure-app-copy.db',
  append: 'search-measure-append.db',
};
// Folders of their own: `src/db/db.js` decides the file's name.
const STORE_DIRS = { store: 'search-measure-store', append: 'search-measure-store-append', upgrade: 'search-measure-store-upgrade' };
const STORE_DB = 'switchboard.db';
const OVERLAY = 'session-backends.json';
const INDEXES = ['all', 'main', 'today'];
const SIDECARS = ['', '-wal', '-shm', '-journal'];
const OWN_FILES = [...SHARDS.map(FILES.extract), ...INDEXES.map(FILES.index), FILES.appCopy, FILES.append,
  ...Object.values(STORE_DIRS).map((d) => path.join(d, STORE_DB)), path.join(STORE_DIRS.upgrade, OVERLAY)]
  .flatMap((name) => SIDECARS.map((s) => name + s));

/** A refusal in this script's own words. Its message is printed; any other error's is not, it may quote a path. */
class Refusal extends Error {}

function usage() {
  console.log(`Usage: node scripts/measure-search-index.js <command> [options]

  files                                 transcripts per store: count, size. Reads no content
  extract --out=<dir>                   read every transcript into <dir>, one row per turn (two processes, shows progress)
  summary --out=<dir>                   volume of the extract: sessions, turns, text, lengths against the index limits
  size    --out=<dir> --db=<file>       copy an app database into <dir> and report its size and its search tables
  build   --out=<dir> [--index=<name>]  build an index: all (default), main (no subagents) or today (the texts an app
                                        from before #951 had indexed, from the copy \`size\` made)
  fill    --out=<dir>                   build the index of the app's own store module from what its parsers report
  upgrade --out=<dir> --db=<file> [--kill=scan|pieces|filler]
                                        copy an app database into <dir> and bring it up to date with the app's own scans over the
                                        real transcripts: time to filled, the blocks of the main thread, and whether what the user
                                        owns is unchanged. --kill ends the process at that point; --again=1 instead of --db goes on
                                        with the same copy
  query   --out=<dir> [--index=<name>]  time searches on one index, or on every one there is; \`app\` is the copy itself,
                                        \`store\` what \`fill\` built (asked only by name)
  append  --out=<dir> [--index=<name>]  time growing sessions on a scratch copy of index all (default), main or store
  check   [--a=<source>] [--b=<source>] [--every=<n>]
                                        compare two turn sources over whole transcripts, every n-th file (default 4) for
                                        at most ${CHECK_BUDGET_MS / 1000} seconds. Sources: ${Object.keys(TURN_SOURCES).join(', ')}
  clean   --out=<dir>                   remove the files this script created in <dir>; the folder stays

<dir> will hold transcript text. It must lie outside a git checkout, an app data folder and a CLI's store.
Prints counts, sizes and times only.`);
}

// --- transcripts -------------------------------------------------------------------------------------------------------

const storeRoot = {
  claude: () => process.env.SWITCHBOARD_STORE_CLAUDE || path.join(os.homedir(), '.claude', 'projects'),
  codex: () => process.env.SWITCHBOARD_STORE_CODEX
    || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'),
  pi: () => process.env.SWITCHBOARD_STORE_PI || process.env.PI_CODING_AGENT_SESSION_DIR
    || path.join(os.homedir(), '.pi', 'agent', 'sessions'),
};

/** Every transcript, sorted by path: { backend, kind: 'main'|'sub', file, size }. A Codex subagent shows only in its content. */
function listTranscripts() {
  const out = [];
  const walk = (backend, root, dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) { walk(backend, root, file); continue; }
      if (!e.name.endsWith('.jsonl')) continue;
      let size;
      try { size = fs.statSync(file).size; } catch { continue; }
      const sub = path.relative(root, file).split(path.sep).includes('subagents');
      out.push({ backend, kind: sub ? 'sub' : 'main', file, size });
    }
  };
  for (const backend of BACKENDS) walk(backend, storeRoot[backend](), storeRoot[backend]());
  return out.sort((a, b) => (a.file < b.file ? -1 : 1));
}

/** The sessions that lie in databases, for `check`: { backend, kind, file }, `file` being the session id in Hermes' one store. */
function listStoreSessions() {
  return [
    ...agyBackend.discoverSessions().map((h) => ({ backend: 'agy', kind: 'main', file: h.path })),
    ...hermesReader.discoverSessions().map((h) => ({ backend: 'hermes', kind: 'main', file: h.sessionId })),
  ];
}

const hashOf = (text) => crypto.createHash('sha1').update(text).digest('hex');

/** The parsed lines of a transcript. Split as bytes: a file can be longer than the longest string. */
function* linesOf(buffer) {
  let from = 0;
  while (from < buffer.length) {
    let to = buffer.indexOf(10, from);
    if (to < 0) to = buffer.length;
    if (to > from) {
      let line = null;
      try { line = JSON.parse(buffer.toString('utf8', from, to)); } catch { /* cut, or being written */ }
      if (line && typeof line === 'object') yield line;
    }
    from = to + 1;
  }
}

function isCodexSubagent(line) {
  const p = line && line.type === 'session_meta' && line.payload;
  return !!p && (/^(subagent|guardian_review)$/.test(p.thread_source) || !!(p.source && typeof p.source === 'object' && p.source.subagent));
}

const blocksOf = (content) => (Array.isArray(content) ? content.filter(Boolean) : []);
const textOf = (content) => (typeof content === 'string' ? content
  : blocksOf(content).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n')).trim();
const toolsOf = (content, type) => blocksOf(content).filter((b) => b.type === type && typeof b.name === 'string').map((b) => b.name);

// This script's own reading of a line, as { role, text, tools, opens? }. It goes beside the digests so that `check` has two
// independent readings to compare, and because they take a whole file as one string. Tool input and output are not read: they are not indexed.
// Two known differences for Pi in `check`: this reads every branch of the file, where the app follows the active one,
// and it keeps Pi's own tool names, where the digest has the viewer's (`Bash` for `bash`), so a session with tools differs.
const MESSAGE_OF = {
  claude(line, sub) {
    if (line.isMeta || (line.isSidechain && !sub)) return null;
    const content = line.message && line.message.content;
    if (line.type === 'assistant') return { role: 'assistant', text: textOf(content), tools: toolsOf(content, 'tool_use') };
    if (line.type !== 'user' || claudeView.isTaskNotification(line) || (!sub && claudeView.isPeerMessage(line))) return null;
    const shown = claudeView.displayedLine(line);
    if (!shown) return null;
    const text = textOf(shown.message && shown.message.content);
    const written = claudeReader.isUsersPrompt(sub ? { ...line, isSidechain: false } : line) && !/^(\[Request interrupted by user|<bash-(stdout|stderr)>)/.test(text);
    return { role: 'user', text, tools: [], opens: written };
  },
  codex(line) {
    const p = line.payload;
    if (line.type !== 'response_item' || !p) return null;
    if (p.type === 'function_call' || p.type === 'custom_tool_call') return { role: 'assistant', text: '', tools: p.name ? [p.name] : [] };
    if (p.type !== 'message') return null;
    const text = codexParser.messageText(p).trim();
    if (p.role === 'user') {
      if (codexParser.looksLikeInjectedContext(text)) return null;
      const shell = text.startsWith('<user_shell_command>') && text.includes('</command>');
      return { role: 'user', text: shell ? `${text.slice(text.indexOf('<command>') + 9, text.indexOf('</command>')).trim()} ${text.split('</user_shell_command>').slice(1).pop() || ''}`.trim() : text, tools: [] };
    }
    return p.role === 'assistant' ? { role: 'assistant', text, tools: [] } : null;
  },
  pi(line) {
    const m = line.type === 'message' && line.message;
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
    return { role: m.role, text: textOf(m.content), tools: m.role === 'assistant' ? toolsOf(m.content, 'toolCall') : [] };
  },
};

/**
 * Messages as turns, uncut: { n, user, assistant, tools, messages }. The rule of `src/session/turn-view.js`, which cuts
 * what it returns and so cannot be asked: a user message with text opens a turn, turn 0 is what comes before the first.
 * A message with `opens: false` joins the open turn on the assistant's side. A turn 0 that holds tool calls and no text is left
 * out, as the index does.
 */
function groupTurns(messages) {
  const turns = [];
  let cur = null;
  let n = 0;
  for (const m of messages) {
    const tools = m && m.tools ? m.tools : [];
    if (!m || (!m.text && !(m.role === 'assistant' && tools.length))) continue;
    const opens = opensTurn(m);
    if (opens || !cur) {
      cur = { n: opens ? ++n : 0, user: [], assistant: [], tools: {}, messages: 0 };
      turns.push(cur);
    }
    if (m.text) { cur[opens ? 'user' : 'assistant'].push(m.text); cur.messages++; }
    for (const t of tools) cur.tools[t] = (cur.tools[t] || 0) + 1;
  }
  return turns.filter((t) => t.n || t.messages).map((t) => ({ ...t, user: t.user.join('\n\n'), assistant: t.assistant.join('\n\n') }));
}

/** One transcript as this script reads it. `kind` is corrected for a Codex subagent. */
function readTurns({ backend, kind }, buffer) {
  const messages = [];
  let first = true;
  let actual = kind;
  for (const line of linesOf(buffer)) {
    if (first && backend === 'codex' && isCodexSubagent(line)) actual = 'sub';
    first = false;
    messages.push(MESSAGE_OF[backend](line, actual === 'sub'));
  }
  return { kind: actual, turns: groupTurns(messages) };
}

// What `check` can compare. A source answers `turnsOf(transcript, buffer)` with [{ n, user, assistant, tools }], `tools`
// being name to count, or null for a transcript it does not cover. That is the shape the parsers report as
// `searchTurns.turns` (#951).
const TURN_SOURCES = {
  digest: {
    turnsOf({ backend, kind, file }, buffer) {
      const { messagesFromTail, messageOf } = require(`../src/backends/${backend}/turn-digest`);
      if (!buffer) return groupTurns((backend === 'agy' ? agyParser.readMessages(file) : hermesReader.readMessages(file, { limit: 1e6, turns: true })).map(messageOf));
      return groupTurns(messagesFromTail(buffer.toString('utf8'), { subagent: kind === 'sub' }));
    },
  },
  // No reading of its own for the databases.
  script: { turnsOf: (transcript, buffer) => (buffer ? readTurns(transcript, buffer).turns : null) },
  // The app's parsers. They read the file themselves, so a transcript that grew since `buffer` was read is not compared, and
  // neither is one that makes no row (a Codex internal rollout, a transcript without a prompt).
  parser: {
    turnsOf({ backend, kind, file }, buffer) {
      const row = backend === 'claude' ? claudeReader.readSessionFile(file, 'folder', REPO, kind === 'sub' ? { parentSessionId: 'parent' } : {})
        : backend === 'hermes' ? hermesReader.parseSession({ kind: 'db', sessionId: file })
          : { codex: codexParser, pi: piParser, agy: agyParser }[backend].parseSession({ kind: 'file', path: file });
      return row && (!buffer || fs.statSync(file).size === buffer.length) ? row.searchTurns.turns : null;
    },
  },
};

// --- the output folder ---------------------------------------------------------------------------------------------------

/** The folder named by --out, or a refusal when text must not be written there. */
function outFolder(opts) {
  if (!opts.out) throw new Refusal('--out=<dir> is required.');
  const dir = path.resolve(opts.out);
  const home = os.homedir();
  const named = Object.keys(process.env)
    .filter((k) => /^(SWITCHBOARD_(STORE_\w+|DATA_DIR|USER_DATA)|CLAUDE_CONFIG_DIR|CODEX_HOME|HERMES_HOME|PI_CODING_AGENT_\w*DIR)$/.test(k)).map((k) => process.env[k]);
  // Where the app keeps its window data: Electron's `appData`, by platform.
  const appData = [process.env.APPDATA, process.env.XDG_CONFIG_HOME, path.join(home, '.config'), path.join(home, 'Library', 'Application Support')].filter(Boolean);
  const refused = [REPO, ...BACKENDS.map((b) => storeRoot[b]()), ...named, hermesHome(),
    ...appData.flatMap((d) => [path.join(d, 'Switchboard'), path.join(d, 'Switchboard-dev')]),
    ...['.switchboard', '.switchboard-dev', '.claude', '.codex', '.pi', '.hermes', '.gemini'].map((d) => path.join(home, d)),
    ...(opts.db ? [path.dirname(path.resolve(opts.db))] : [])];
  // The walk up finds what no list can name: another checkout, and a data folder that was moved.
  const marked = (d) => fs.existsSync(path.join(d, '.git')) || fs.existsSync(path.join(d, 'switchboard.db'))
    || (path.dirname(d) !== d && marked(path.dirname(d)));
  if (refused.some((r) => r && isAtOrInside(dir, r)) || marked(realPathish(dir))) {
    throw new Refusal('--out lies inside a git checkout, an app data folder or a CLI\'s store. Name another folder.');
  }
  return dir;
}

function removeDb(dir, name) {
  for (const s of SIDECARS) fs.rmSync(path.join(dir, name + s), { force: true });
}

function openOwn(dir, name, hint) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) throw new Refusal(`Nothing to read: run \`${hint}\` first.`);
  return new Database(file, { readonly: true });
}

/** The extract, both halves. A half without its `done` row was interrupted. */
function openExtract(dir) {
  return SHARDS.map((shard) => {
    const db = openOwn(dir, FILES.extract(shard), 'extract');
    if (!db.prepare('SELECT count(*) FROM done').pluck().get()) throw new Refusal('The extract is not complete: run `extract` again.');
    return db;
  });
}

// --- helpers -------------------------------------------------------------------------------------------------------------

const MB = (bytes) => +((bytes || 0) / 1e6).toFixed(1);
const seconds = (since) => +((Date.now() - since) / 1000).toFixed(1);
const at = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const ascending = (values) => values.sort((a, b) => a - b);
const spread = (values) => {
  const v = ascending(values);
  return { count: v.length, p50: at(v, 0.5), p90: at(v, 0.9), p99: at(v, 0.99), max: v[v.length - 1] };
};
function timed(fn) {
  const t = process.hrtime.bigint();
  const value = fn();
  return [Number(process.hrtime.bigint() - t) / 1e6, value];
}

/** The pragmas the app's own connection runs with, so that times compare. */
function appPragmas(db) {
  for (const p of ['journal_mode=WAL', 'synchronous=NORMAL', 'cache_size=-16000', 'mmap_size=268435456', 'wal_autocheckpoint=2000']) db.pragma(p);
}

// --- commands ------------------------------------------------------------------------------------------------------------

function files() {
  const table = {};
  for (const f of listTranscripts()) {
    const row = table[`${f.backend}/${f.kind}`] ||= { files: 0, MB: 0, maxMB: 0, over10MB: 0 };
    row.files++;
    row.MB += f.size;
    row.maxMB = Math.max(row.maxMB, f.size);
    if (f.size > 1e7) row.over10MB++;
  }
  for (const row of Object.values(table)) { row.MB = MB(row.MB); row.maxMB = MB(row.maxMB); }
  console.table(table);
}

async function extractShard(dir, shard) {
  const name = FILES.extract(shard);
  removeDb(dir, name);
  const db = new Database(path.join(dir, name));
  db.pragma('journal_mode=OFF');
  db.pragma('synchronous=OFF');
  db.exec(`CREATE TABLE sess(id INTEGER PRIMARY KEY, backend TEXT, kind TEXT, bytes INT, turns INT);
    CREATE TABLE turn(id INTEGER PRIMARY KEY, sess INT, n INT, messages INT, text TEXT);
    CREATE TABLE done(at INT)`);
  const addSession = db.prepare('INSERT INTO sess VALUES(?,?,?,?,?)');
  const addTurn = db.prepare('INSERT INTO turn(sess,n,messages,text) VALUES(?,?,?,?)');
  // Split by path, not by position: the two processes list the stores on their own, and a file may appear in between.
  const mine = listTranscripts().filter((f) => parseInt(hashOf(f.file).slice(-1), 16) % SHARDS.length === shard);
  const total = mine.reduce((sum, f) => sum + f.size, 0);
  const started = Date.now();
  let told = started;
  let bytes = 0;
  let read = 0;
  for (const [i, f] of mine.entries()) {
    let buffer = null;
    try { buffer = fs.readFileSync(f.file); } catch { /* gone, locked or over 2 GB */ }
    if (buffer) {
      const { kind, turns } = readTurns(f, buffer);
      const id = i * SHARDS.length + shard + 1;
      db.transaction(() => {
        addSession.run(id, f.backend, kind, buffer.length, turns.length);
        for (const t of turns) addTurn.run(id, t.n, t.messages, [t.user, t.assistant].filter(Boolean).join('\n\n'));
      })();
      read++;
    }
    bytes += f.size;
    if (Date.now() - told > PROGRESS_MS) {
      told = Date.now();
      console.log(`half ${shard + 1}: ${i + 1} of ${mine.length} files, ${Math.round((bytes / total) * 100)} % of the bytes, ${seconds(started)} s`);
      await new Promise(setImmediate);   // lets the line out, and a failed other half in
    }
  }
  db.prepare('INSERT INTO done VALUES(?)').run(Date.now());
  db.close();
  console.log(`half ${shard + 1}: done, ${read} files read, ${mine.length - read} unreadable, ${MB(bytes)} MB, ${seconds(started)} s`);
}

async function extract(dir, opts) {
  if (opts.shard !== undefined) return extractShard(dir, 1);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, [__filename, 'extract', `--out=${dir}`, '--shard=1'], { stdio: ['ignore', 'inherit', 'inherit'] });
  const ended = new Promise((resolve) => { child.on('error', () => resolve(1)); child.on('exit', (code) => resolve(code === null ? 1 : code)); });
  try {
    await extractShard(dir, 0);
  } catch (err) {
    child.kill();
    throw err;
  }
  if (await ended) throw new Refusal('The second process failed; the extract is not complete.');
}

function summary(dir) {
  const groups = {};
  const lengths = { main: [], sub: [] };
  const perSession = { main: [], sub: [] };
  const turnCounts = { main: [], sub: [] };
  const empty = { main: 0, sub: 0 };
  for (const db of openExtract(dir)) {
    const sessions = new Map(db.prepare('SELECT * FROM sess').all().map((s) => [s.id, { ...s, chars: 0 }]));
    for (const t of db.prepare('SELECT sess, messages, length(text) chars, length(CAST(text AS BLOB)) bytes FROM turn').iterate()) {
      const s = sessions.get(t.sess);
      const g = groups[`${s.backend}/${s.kind}`] ||= { sessions: 0, turns: 0, messages: 0, textMB: 0 };
      g.turns++;
      g.messages += t.messages;
      g.textMB += t.bytes;
      s.chars += t.chars;
      lengths[s.kind].push(t.chars);
    }
    for (const s of sessions.values()) {
      (groups[`${s.backend}/${s.kind}`] ||= { sessions: 0, turns: 0, messages: 0, textMB: 0 }).sessions++;
      perSession[s.kind].push(s.chars);
      turnCounts[s.kind].push(s.turns);
      if (!s.chars) empty[s.kind]++;
    }
    db.close();
  }
  for (const g of Object.values(groups)) g.textMB = MB(g.textMB);
  console.table(groups);
  const over = (values, limit) => values.filter((v) => v > limit).length;
  for (const kind of ['main', 'sub']) {
    if (!perSession[kind].length) continue;
    console.log(kind === 'main' ? 'Sessions' : 'Subagents');
    console.table({ 'characters per turn': spread(lengths[kind]), 'turns per session': spread(turnCounts[kind]), 'characters per session': spread(perSession[kind]) });
    // The first two are what the index cuts today, the last two what one entry per turn is planned with.
    console.log(`  sessions without text ${empty[kind]}, over 8000 characters ${over(perSession[kind], 8000)}, over 32768 ${over(perSession[kind], 32768)}`);
    console.log(`  turns over 32768 characters ${over(lengths[kind], 32768)}, over 1048576 ${over(lengths[kind], 1048576)}`);
  }
}

/** A consistent copy of a database without leaving a file beside the original. */
async function copyDatabase(source, target) {
  const has = (suffix) => fs.existsSync(source + suffix);
  if (has('-wal') && has('-shm')) {
    const db = new Database(source, { readonly: true, fileMustExist: true });
    try { await db.backup(target); } finally { db.close(); }
    return 'backup';
  }
  if (has('-journal')) throw new Refusal('The database has an unfinished write. Start and close its app, then try again.');
  // The app is closed (or was killed, then the -wal holds the last writes and belongs to the copy).
  const state = () => ['', '-wal'].map((s) => { try { const f = fs.statSync(source + s); return `${f.size}/${f.mtimeMs}`; } catch { return '-'; } }).join();
  const before = state();
  for (const s of ['', '-wal']) if (has(s)) fs.copyFileSync(source + s, target + s);
  if (state() !== before || has('-shm')) throw new Refusal('The database was opened while it was copied. Try again.');
  return 'file copy';
}

async function size(dir, opts) {
  if (!opts.db) throw new Refusal('--db=<file> is required.');
  const source = path.resolve(opts.db);
  if (!fs.existsSync(source)) throw new Refusal('There is no database at --db.');
  fs.mkdirSync(dir, { recursive: true });
  removeDb(dir, FILES.appCopy);
  const started = Date.now();
  let how;
  try { how = await copyDatabase(source, path.join(dir, FILES.appCopy)); } catch (err) { removeDb(dir, FILES.appCopy); throw err; }
  console.log(`copied (${how}) in ${seconds(started)} s`);
  const db = new Database(path.join(dir, FILES.appCopy));
  const number = (p) => db.pragma(p, { simple: true });
  console.log(`SQLite ${db.prepare('SELECT sqlite_version()').pluck().get()}, ${MB(number('page_count') * number('page_size'))} MB, of it free ${MB(number('freelist_count') * number('page_size'))} MB`);
  console.table(db.prepare('SELECT name, round(sum(pgsize) / 1e6, 2) MB FROM dbstat GROUP BY 1 ORDER BY 2 DESC LIMIT 14').all());
  console.table(db.prepare(`SELECT m.type, count(*) entries, sum(m.id LIKE 'sub:%') subagents, round(sum(length(CAST(c.body AS BLOB))) / 1e6, 2) bodyMB
    FROM search_map m JOIN search_content c ON c.rowid = m.rowid GROUP BY 1`).all());
  db.close();
}

function* sourceRows(dir, index) {
  if (index === 'today') {
    const db = openOwn(dir, FILES.appCopy, 'size');
    yield* db.prepare(`SELECT m.rowid sess, 1 n, c.title || char(10) || c.body body
      FROM search_map m JOIN search_content c ON c.rowid = m.rowid WHERE m.type = 'session'`).iterate();
    db.close();
    return;
  }
  const halves = openExtract(dir);
  for (const kind of index === 'main' ? ['main'] : ['main', 'sub']) {
    for (const db of halves) {
      yield* db.prepare("SELECT t.sess, t.n, t.text body FROM turn t JOIN sess s ON s.id = t.sess WHERE s.kind = ? AND t.text <> '' ORDER BY t.id").iterate(kind);
    }
  }
  for (const db of halves) db.close();
}

function build(dir, opts) {
  const index = opts.index || 'all';
  if (!INDEXES.includes(index)) throw new Refusal(`--index is one of ${INDEXES.join(', ')}.`);
  const rows = sourceRows(dir, index);
  let next = rows.next();   // refuses before the old index is removed
  const name = FILES.index(index);
  const file = path.join(dir, name);
  removeDb(dir, name);
  const db = new Database(file);
  db.pragma('auto_vacuum=INCREMENTAL');
  appPragmas(db);
  db.exec(`CREATE TABLE content(rowid INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE map(rowid INTEGER PRIMARY KEY, sess INT NOT NULL, n INT NOT NULL);
    CREATE INDEX map_sess ON map(sess, n);
    CREATE VIRTUAL TABLE fts USING fts5(body, content='content', tokenize='trigram case_sensitive 0')`);
  const addContent = db.prepare('INSERT INTO content VALUES(?,?)');
  const addMap = db.prepare('INSERT INTO map VALUES(?,?,?)');
  const addFts = db.prepare('INSERT INTO fts(rowid,body) VALUES(?,?)');
  let count = 0;
  let bytes = 0;
  let ftsMs = 0;
  const flush = db.transaction((batch) => {
    for (const r of batch) {
      count++;
      addMap.run(count, r.sess, r.n);
      addContent.run(count, r.body);
      ftsMs += timed(() => addFts.run(count, r.body))[0];
      bytes += Buffer.byteLength(r.body);
    }
  });
  let started = Date.now();
  while (!next.done) {
    const batch = [];
    for (; !next.done && batch.length < 200; next = rows.next()) batch.push(next.value);
    flush(batch);
  }
  db.pragma('wal_checkpoint(TRUNCATE)');
  const result = { index, entries: count, textMB: MB(bytes), buildS: seconds(started), ofItIndexS: +(ftsMs / 1000).toFixed(1), fileMB: MB(fs.statSync(file).size) };
  started = Date.now();
  db.exec("INSERT INTO fts(fts) VALUES('optimize')");
  result.mergeS = seconds(started);
  started = Date.now();
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
  result.vacuumS = seconds(started);
  result.fileAfterMB = MB(fs.statSync(file).size);
  const pages = db.prepare('SELECT sum(pgsize) FROM dbstat WHERE name = ?').pluck();
  result.indexMB = MB(pages.get('fts_data'));
  result.contentMB = MB(pages.get('content'));
  db.close();
  console.table([result]);
}

/** Search words per kind, drawn from the sessions' turns by how many turns hold them. The draw repeats: fixed seed. */
function drawTerms(dir) {
  const PER_KIND = 20;
  const bodies = [];
  for (const db of openExtract(dir)) {
    for (const b of db.prepare("SELECT t.text FROM turn t JOIN sess s ON s.id = t.sess WHERE s.kind = 'main' AND t.text <> ''").pluck().iterate()) bodies.push(b);
    db.close();
  }
  const words = new Map();
  const pairs = new Map();
  const count = (map, found) => { for (const x of new Set(found || [])) map.set(x, (map.get(x) || 0) + 1); };
  for (const b of bodies) {
    const lower = b.toLowerCase();
    count(words, lower.match(/[a-z]{4,14}/g));
    count(pairs, lower.match(/(?<![a-z])[a-z]{4,12} [a-z]{4,12}(?![a-z])/g));
  }
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (from) => {
    const left = from.slice();
    const out = [];
    while (out.length < PER_KIND && left.length) out.push(left.splice(Math.floor(random() * left.length), 1)[0]);
    return out;
  };
  const N = bodies.length;
  const held = (low, high, length = 5) => [...words].filter(([w, c]) => c >= low && c <= high && w.length >= length).map(([w]) => w);
  const second = held(N * 0.03, N * 0.2);
  const long = new RegExp(`[^\\r\\n\\t]{${FTS_QUERY_MAX_CHARS}}`);
  // A term is a list of phrases that must all be there.
  const one = (list) => list.map((t) => [t]);
  return {
    rare: one(pick(held(1, 2, 7))),
    medium: one(pick(held(N * 0.02, N * 0.05))),
    common: one(pick(held(N * 0.2, N * 0.6))),
    partOfWord: one(pick(held(N * 0.01, N * 0.05, 8)).map((w) => w.slice(1, -1))),
    twoWords: one(pick([...pairs].filter(([, c]) => c >= 5).map(([p]) => p))),
    bothWords: pick(second).map((w, i) => [w, second[(i * 37) % second.length]]),
    longest: one(pick(bodies.filter((b) => b.length > 500)).map((b) => (long.exec(b.slice(200)) || [])[0]).filter(Boolean)),
  };
}

const SEARCH_LIMIT = 50;

function searcher(db, isApp) {
  const match = (phrases) => phrases.map((p) => buildFtsMatch(p, false)).join(' AND ');
  if (isApp) {
    // The sidebar's statement, a copy of `searchQuery` in src/workers/search-query.js.
    const search = db.prepare(`SELECT search_map.id, snippet(search_fts, 1, '<mark>', '</mark>', '...', 40) AS snippet
      FROM search_fts JOIN search_map ON search_fts.rowid = search_map.rowid
      WHERE search_map.type = ? AND search_fts MATCH ? ORDER BY rank LIMIT ?`);
    return (phrases) => search.all('session', match(phrases), SEARCH_LIMIT);
  }
  const search = db.prepare(`SELECT m.sess, m.rowid, min(h.r) r, count(*) turns
    FROM (SELECT rowid, rank r FROM fts WHERE fts MATCH ?) h JOIN map m ON m.rowid = h.rowid
    GROUP BY m.sess ORDER BY r LIMIT ?`);
  const body = db.prepare('SELECT body FROM content WHERE rowid = ?').pluck();
  return (phrases) => {
    const hits = search.all(match(phrases), SEARCH_LIMIT);
    for (const h of hits) h.excerpt = excerptAround(body.get(h.rowid), phrases[0]);
    return hits;
  };
}

// --- the app's own store module --------------------------------------------------------------------------------------------

/** `src/db/db.js` on a database under --out. It opens its file when it loads, so the folder is set first and checked after. */
function openStore(dir, which) {
  if (require.cache[require.resolve('../src/db/connection')]) throw new Refusal('A database module was loaded too early.');
  process.env.SWITCHBOARD_DATA_DIR = path.join(dir, STORE_DIRS[which]);
  const app = require('../src/db/db');
  if (!isAtOrInside(app.DB_PATH, dir)) throw new Refusal('The store module opened another database.');
  return { app, db: require('../src/db/connection').db };
}

const ms = (values) => { const v = ascending(values.slice()); return v.length ? { times: v.length, p50ms: +at(v, 0.5).toFixed(2), p95ms: +at(v, 0.95).toFixed(2), maxMs: +v[v.length - 1].toFixed(1), sumS: +(v.reduce((a, b) => a + b, 0) / 1000).toFixed(2) } : { times: 0 }; };

/** How busy the whole machine was since the last call, in percent: this process and every other. */
let cpuBefore = null;
function machineLoad() {
  const now = os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 });
  const was = cpuBefore || { idle: 0, all: 0 };
  cpuBefore = now;
  return Math.round(100 * (1 - (now.idle - was.idle) / Math.max(1, now.all - was.all)));
}

/** Every session as the entry the write sink will hand to the store, in the batches it comes in: a Claude folder, else one session. */
function* reportedBatches() {
  const batches = new Map();
  for (const t of [...listTranscripts(), ...listStoreSessions()]) {
    const inClaude = t.backend === 'claude' && path.relative(storeRoot.claude(), t.file).split(path.sep);
    const key = inClaude ? inClaude[0] : `${t.backend} ${t.file}`;
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push({ ...t, folder: inClaude ? inClaude[0] : t.backend, parentSessionId: inClaude && t.kind === 'sub' ? inClaude[1] : undefined });
  }
  for (const batch of batches.values()) {
    yield batch.map(({ backend, file, folder, parentSessionId }) => {
      let row = null;
      try {
        row = backend === 'claude' ? claudeReader.readSessionFile(file, folder, REPO, parentSessionId ? { parentSessionId } : {})
          : backend === 'hermes' ? hermesReader.parseSession({ kind: 'db', sessionId: file })
            : { codex: codexParser, pi: piParser, agy: agyParser }[backend].parseSession({ kind: 'file', path: file });
      } catch { /* unreadable */ }
      const name = row && (row.customTitle || row.aiTitle);
      return row && { sessionId: row.sessionId, folder, source: file, title: `${name ? `${name} ` : ''}${row.summary || ''}`, report: row.searchTurns };
    }).filter(Boolean);
  }
}

function tableSizes(db) {
  const of = db.prepare('SELECT COALESCE(sum(pgsize), 0) FROM dbstat WHERE name = ?').pluck();
  const names = ['search_session', 'sqlite_autoindex_search_session_1', 'search_turn', 'sqlite_autoindex_search_turn_1', 'search_turn_text',
    'search_turn_fts_data', 'search_turn_fts_idx', 'search_turn_fts_docsize'];
  return Object.fromEntries([...names.map((n) => [n, MB(of.get(n))]), ['all of them', MB(names.reduce((sum, n) => sum + of.get(n), 0))]]);
}

/** The filler as the app runs it, with the time of every slice. */
async function runFiller(app, opts) {
  const repair = app.searchIndexRepair[1];
  const spent = { indexNext: [], removeNext: [], mergeNext: [], clean: [], inspect: [] };
  const watched = Object.fromEntries(Object.entries(repair).map(([name, fn]) => [name, (...args) => { const [t, v] = timed(() => fn(...args)); spent[name].push(t); return v; }]));
  const warned = [];
  const started = Date.now();
  await require('../src/app/search-repair').createSearchRepair({ repair: watched, log: { info() {}, warn: (l) => warned.push(l) } }).run(opts);
  if (warned.length) throw new Refusal('The filler failed.');
  return { wallS: seconds(started), spent };
}

async function fill(dir) {
  fs.mkdirSync(path.join(dir, STORE_DIRS.store), { recursive: true });
  removeDb(dir, path.join(STORE_DIRS.store, STORE_DB));
  const { app, db } = openStore(dir, 'store');
  machineLoad();
  const started = Date.now();
  const calls = [];
  const counts = { sessions: 0, applied: 0, foreign: 0, none: 0, gap: 0, reportedTurns: 0, batches: 0 };
  let largest = { MB: 0 };
  let told = Date.now();
  for (const batch of reportedBatches()) {
    const [t, answer] = timed(() => app.applyTurnReports(batch));
    calls.push(t);
    counts.batches++;
    counts.sessions += batch.length;
    for (const r of answer.results) counts[r.result]++;
    let chars = 0;
    for (const e of batch) for (const turn of e.report ? e.report.turns : []) { counts.reportedTurns++; chars += turn.user.length + turn.assistant.length; }
    if (MB(chars) > largest.MB) largest = { MB: MB(chars), sessions: batch.length, ms: Math.round(t) };
    if (Date.now() - told > PROGRESS_MS) { told = Date.now(); console.log(`${counts.sessions} sessions, ${seconds(started)} s`); }
  }
  console.log(`written in ${seconds(started)} s, reading the transcripts included; machine load ${machineLoad()} %`);
  console.table([counts]);
  console.log('one call per batch (a Claude folder, else a session), on the thread that writes:');
  console.table([ms(calls)]);
  console.log('the batch with the most text:');
  console.table([largest]);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const file = () => MB(fs.statSync(app.DB_PATH).size);
  const beforeFill = file();
  const { wallS, spent } = await runFiller(app);
  console.log(`filler: ${wallS} s with its pauses; machine load ${machineLoad()} %`);
  console.table({ 'index slice': ms(spent.indexNext), 'merge step': ms(spent.mergeNext), 'check': ms(spent.inspect) });
  db.pragma('wal_checkpoint(TRUNCATE)');
  const beforeVacuum = file();
  const [vacuumMs] = timed(() => app.fullVacuum());
  db.pragma('wal_checkpoint(TRUNCATE)');
  console.table([{ fileMB: beforeFill, filledAndMergedMB: beforeVacuum, vacuumS: +(vacuumMs / 1000).toFixed(1), afterVacuumMB: file() }]);
  console.table([tableSizes(db)]);
  const n = (sql) => db.prepare(sql).pluck().get();
  console.table([{ sessions: n('SELECT count(*) FROM search_session'), turns: n('SELECT count(*) FROM search_turn WHERE turn >= 0 AND part = 0'),
    rows: n('SELECT count(*) FROM search_turn'), titles: n('SELECT count(*) FROM search_turn WHERE turn < 0'), laterParts: n('SELECT count(*) FROM search_turn WHERE part > 0'),
    cutSessions: n('SELECT count(*) FROM search_session WHERE truncated IS NOT NULL'), textMB: MB(n('SELECT sum(octet_length(title) + octet_length(body)) FROM search_turn_text')) }]);
  console.log(`out of step: ${JSON.stringify(app.searchIndexRepair[1].inspect())}`);
  app.closeDb();
}

/** The rows the user owns, as a count and a hash per table. */
function ownedRows(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()
    .filter((t) => /^(session_meta|project_meta|bookmarks|tags?|session_tags|project_tags|tag_defs|tasks|session_change_entry|saved_variables|settings|session_timeline)$/.test(t));
  return Object.fromEntries(tables.map((t) => {
    const rows = db.prepare(`SELECT * FROM ${t}${t === 'settings' ? " WHERE key <> 'searchTurnsFilled'" : ''}`).raw().all().map((r) => JSON.stringify(r)).sort();
    return [t, `${rows.length} ${hashOf(rows.join('\n')).slice(0, 10)}`];
  }));
}

/** The first launch after an update, without the app: the modules `src/main.js` wires, the real worker threads, the real transcripts. */
async function upgrade(dir, opts) {
  if (opts.kill && !['scan', 'pieces', 'filler'].includes(opts.kill)) throw new Refusal('--kill is scan, pieces or filler.');
  const folder = path.join(dir, STORE_DIRS.upgrade);
  if (!opts.again) {
    if (!opts.db || !fs.existsSync(path.resolve(opts.db))) throw new Refusal('--db=<file> is required.');
    fs.mkdirSync(folder, { recursive: true });
    removeDb(dir, path.join(STORE_DIRS.upgrade, STORE_DB));
    await copyDatabase(path.resolve(opts.db), path.join(folder, STORE_DB));
  } else if (!fs.existsSync(path.join(folder, STORE_DB))) throw new Refusal('There is no copy to go on with.');
  const { app, db } = openStore(dir, 'upgrade');   // brings the schema up to date, so the comparison starts here
  const owned = JSON.stringify(ownedRows(db));
  const kill = () => { console.log(`killed: ${opts.kill}`); process.kill(process.pid, 'SIGKILL'); };
  // Every pass of the event loop that took longer than 5 ms, and how long each batch of writes was.
  const blocks = [];
  const lanes = {};
  let watching = true;
  (function watch(last) { const now = performance.now(); if (now - last > 5) blocks.push(now - last); if (watching) setImmediate(watch, performance.now()); })(performance.now());
  require('../src/perf').setSlowWorkLog({ info: (l) => { const m = /\[slow-work\] (\S+) held the main thread (\d+)ms/.exec(l); if (m && /apply/.test(m[1])) (lanes[m[1]] ||= []).push(+m[2]); } }, 0);

  let failures = 0;
  const quiet = { info() {}, debug() {}, silly() {}, warn() { failures++; }, error() { failures++; } };
  const backends = require('../src/backends');
  require('../src/backends/claude').setRoots([storeRoot.claude()]);
  backends.init({ getGlobalSettings: () => app.getSetting('global') || {} });
  require('../src/session/session-backends')._configureForTests({ filePath: path.join(folder, OVERLAY) });
  const [plans, turns] = app.searchIndexRepair;
  if (opts.kill === 'filler') { const next = turns.indexNext; let slices = 0; turns.indexNext = (n) => { if (++slices === 25) setImmediate(kill); return next(n); }; }
  const repair = require('../src/app/search-repair').createSearchRepair({ repair: app.searchIndexRepair, log: quiet });
  repair.resume();
  app.setLeftOverListener((work) => repair.noteWaiting(work));
  const cache = require('../src/index/session-cache');
  const client = require('../src/index/index-worker-client');
  const writes = require('../src/index/index-writes');
  const state = require('../src/app/search-fill').createSearchFill({
    getSetting: app.getSetting, setSetting: app.setSetting, hasOldSessionRows: app.hasSearchSessions,
    retireOldRows: () => { app.emptySearchSessions(); repair.noteWaiting({ toIndex: 1 }, plans); },
    sessionsWithoutEntry: app.cachedWithoutEntry, oldEntry: app.getOldSearchSession, titleOf: (row) => writes.buildSearchEntry(row).title, carryOver: app.carryOver,
    sessionsToCheck: app.cachedWithoutTurns, getBackend: (id) => backends.get(id), isRemovedProject: writes.isRemovedProject, markForReread: app.forgetParserVersion,
    rereadFolder: cache.rereadFolder, markTurnsStale: app.markTurnsStale, deleteUncached: app.deleteUncachedTurns, indexWaiting: () => repair.run({ merge: false }),
    rowsWaiting: () => turns.inspect().notIndexed, sessionsMissing: writes.turnsMissing, getAppQuitting: () => false, log: quiet,
  });
  let calls = 0;
  const read = new Set();   // every session a scan wrote: a second start should read only what changed
  const upsertCachedSessions = (rows) => { for (const r of rows) read.add(r.sessionId); return app.upsertCachedSessions(rows); };
  const applyTurnReports = (entries) => {
    const answer = app.applyTurnReports(entries);
    if ((opts.kill === 'scan' && ++calls === 6) || (opts.kill === 'pieces' && entries[0].report && entries[0].report.to !== undefined)) setImmediate(kill);
    return answer;
  };
  cache.init({
    PROJECTS_DIR: storeRoot.claude(), activeSessions: new Map(), getMainWindow: () => null, log: quiet, db: { ...app, applyTurnReports, upsertCachedSessions, deleteSearchSession: app.deleteTurnSession },
    onScanApplied: (failed) => state.noteScanApplied(failed), onTurnsMissed: (rows) => client.readInFull(rows), onTurnsUnread: (id) => state.noteUnread(id),
  });
  client.init({ PROJECTS_DIR: storeRoot.claude(), log: quiet, db: app, isAppQuitting: () => false, fullReconcilePosted: () => state.fullReconcilePosted() });

  machineLoad();
  const started = Date.now();
  const [startMs] = timed(() => state.start());
  const [listMs] = timed(() => cache.buildProjectsFromCache(false));
  await cache.populateCacheViaWorker({ incremental: true });
  const scanS = seconds(started);
  await client.postReconcile();
  const readS = seconds(started);
  // A sweep the app would ask for by itself completes a state that is still open.
  for (let i = 1; state.isPending() && i < 1200; i++) { await new Promise((done) => setTimeout(done, 100)); if (i % 100 === 0 && !repair.isIndexing()) client.postReconcile(); }
  watching = false;
  console.table([{ startMs: Math.round(startMs), listMs: Math.round(listMs), scanS, allReadS: readS, filledS: state.isPending() ? 'NOT FILLED' : seconds(started), sessionsRead: read.size, load: `${machineLoad()} %`, warnings: failures }]);
  const spread = (v) => ({ ...ms(v), over50: v.filter((x) => x > 50).length, over100: v.filter((x) => x > 100).length });
  console.table({ 'blocks over 5 ms': spread(blocks), ...Object.fromEntries(Object.entries(lanes).map(([k, v]) => [k, spread(v)])) });
  await repair.run();
  app.optimizeSearchIndex();
  if (app.needsFullVacuum(app.freeSpace())) app.fullVacuum();
  db.pragma('wal_checkpoint(TRUNCATE)');
  const n = (sql) => db.prepare(sql).pluck().get();
  console.table([{ afterUpkeepMB: MB(fs.statSync(app.DB_PATH).size), listed: n('SELECT count(*) FROM session_cache'), indexed: n('SELECT count(*) FROM search_session'),
    withoutTranscript: n("SELECT count(*) FROM search_session WHERE through = 'carried'"),
    listedWithoutTurns: n('SELECT count(*) FROM session_cache WHERE sessionId NOT IN (SELECT sessionId FROM search_session)'), turns: n('SELECT count(*) FROM search_turn WHERE turn >= 0 AND part = 0'), oldRows: app.hasSearchSessions() }]);
  console.log(`out of step: ${JSON.stringify(app.searchIndexRepair.map((r) => r.inspect()))}`);
  for (const t of ['search_fts', 'search_turn_fts']) db.prepare(`INSERT INTO ${t}(${t}, rank) VALUES('integrity-check', 1)`).run();   // throws when it is not sound
  console.log(`both indexes are sound; what the user owns is ${JSON.stringify(ownedRows(db)) === owned ? 'unchanged' : 'CHANGED'}`);
  client.terminate();
  app.closeDb();
}

/** Take a file out of the system's cache. On Windows an unbuffered open does that, when nobody else holds the file. */
function dropFromCache(file) {
  if (process.platform !== 'win32') return false;
  try { fs.closeSync(fs.openSync(file, 0x02000000)); return true; } catch { return false; }   // libuv's UV_FS_O_DIRECT
}

/** Reads at random places, to see whether `dropFromCache` did anything: the median time of one, in ms. */
function randomRead(file) {
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(4096);
  const pages = Math.floor(fs.fstatSync(fd).size / 4096);
  const times = Array.from({ length: 200 }, (_, i) => timed(() => fs.readSync(fd, buffer, 0, 4096, ((i * 7919) % pages) * 4096))[0]);
  fs.closeSync(fd);
  return +at(ascending(times), 0.5).toFixed(3);
}

function queryStore(dir) {
  const { createTurnSearch } = require('../src/db/search-query-util');
  const file = path.join(dir, STORE_DIRS.store, STORE_DB);
  if (!fs.existsSync(file)) throw new Refusal('Nothing to search: run `fill` first.');
  const ROUNDS = 5;
  const COLD_TERMS = 6;
  // The module takes one phrase, as the app's search does.
  const terms = Object.fromEntries(Object.entries(drawTerms(dir)).map(([kind, list]) => [kind, list.filter((p) => p.length === 1).map(([p]) => p)]).filter(([, l]) => l.length));
  // As the search worker opens it: read-only and no pragma. The second connection has the main one's.
  const open = () => new Database(file, { readonly: true });
  const worker = open();
  const main = open();
  for (const p of ['cache_size=-16000', 'mmap_size=268435456']) main.pragma(p);
  // `searchSessions` leaves subagents out, so its bound names main sessions only.
  const MAIN = "sessionId NOT LIKE 'sub:%'";
  const folders = worker.prepare(`SELECT folder, count(*) n FROM search_session WHERE ${MAIN} GROUP BY 1 ORDER BY 2`).all();
  const scopeOf = (f) => JSON.stringify(worker.prepare(`SELECT sessionId FROM search_session WHERE folder = ? AND ${MAIN}`).pluck().all(f.folder));
  const large = folders[folders.length - 1];
  const middle = folders[Math.floor(folders.length / 2)];
  const variants = {
    'worker, 50': [worker, {}], 'worker, 200': [worker, { limit: 200 }], 'main\'s pragmas, 50': [main, {}],
    [`largest project (${large.n}), 20`]: [worker, { limit: 20, ids: scopeOf(large) }],
    [`middle project (${middle.n}), 20`]: [worker, { limit: 20, ids: scopeOf(middle) }],
    'titles only, 50': [worker, { titleOnly: true }],
  };
  const searches = Object.entries(variants).map(([name, [db, opts]]) => [name, createTurnSearch(db), opts]);
  // The prototype beside it, when `build` made one: same words, same minute, same load.
  const prototype = fs.existsSync(path.join(dir, FILES.index('all'))) ? openOwn(dir, FILES.index('all'), 'build') : null;
  if (prototype) {
    prototype.pragma('mmap_size=268435456');
    const ask = searcher(prototype, false);
    searches.push(['prototype, 50', ({ query: term }) => ask([term]), {}]);
  }
  const times = {};
  const hits = {};
  machineLoad();
  for (let round = 0; round <= ROUNDS; round++) {
    for (const [kind, list] of Object.entries(terms)) {
      for (const [i, term] of list.entries()) {
        for (const [name, search, opts] of searches) {
          const [t, found] = timed(() => search({ query: term, ...opts }));
          if (!round) { ((hits[name] ||= {})[kind] ||= []).push(found.length); continue; }   // the first round fills the caches
          (((times[name] ||= {})[kind] ||= [])[i] ||= []).push(t);
        }
      }
    }
  }
  const table = {};
  for (const [name] of searches) {
    const row = table[name] = {};
    let worst = 0;
    for (const [kind, list] of Object.entries(times[name])) {
      const typical = ascending(list.map((v) => { worst = Math.max(worst, ...v); return at(ascending(v), 0.5); }));
      row[kind] = `${at(typical, 0.5).toFixed(1)} / ${typical[typical.length - 1].toFixed(1)} (${at(ascending(hits[name][kind]), 0.5)})`;
    }
    row.worstSingle = +worst.toFixed(1);
  }
  console.log(`ms: median / slowest term (median of sessions found); a term's time is its median over ${ROUNDS} rounds, variants in turn; machine load ${machineLoad()} %`);
  console.table(table);
  for (const db of [worker, main, prototype]) if (db) db.close();

  const warm = randomRead(file);
  if (!dropFromCache(file)) { console.log('no cold run: the cache cannot be emptied here'); return; }
  console.log(`cold: the file is dropped from the system's cache before every search. One random read ${randomRead(file)} ms then, ${warm} ms before`);
  const cold = {};
  for (const [kind, list] of Object.entries(terms)) {
    const all = { open: [], search: [] };
    for (const term of list.slice(0, COLD_TERMS)) {
      dropFromCache(file);
      const [opening, db] = timed(open);
      all.open.push(opening);
      all.search.push(timed(() => createTurnSearch(db)({ query: term }))[0]);
      db.close();
    }
    const v = ascending(all.search);
    cold[kind] = { p50ms: +at(v, 0.5).toFixed(1), maxMs: +v[v.length - 1].toFixed(1) };
  }
  console.table(cold);
}

async function appendStore(dir) {
  const source = path.join(dir, STORE_DIRS.store, STORE_DB);
  if (!fs.existsSync(source)) throw new Refusal('Nothing to append to: run `fill` first.');
  fs.mkdirSync(path.join(dir, STORE_DIRS.append), { recursive: true });
  removeDb(dir, path.join(STORE_DIRS.append, STORE_DB));
  fs.copyFileSync(source, path.join(dir, STORE_DIRS.append, STORE_DB));   // `fill` closed it after a checkpoint
  const { app, db } = openStore(dir, 'append');
  const TIMES = 200;
  const filler = db.prepare('SELECT substr(body, 100, 400) FROM search_turn_text WHERE octet_length(body) > 2000 ORDER BY rowid LIMIT 500').pluck().all();
  const sessions = db.prepare(`SELECT s.sessionId id, s.turns, sum(octet_length(x.body)) bytes, sum(t.turn = s.turns) parts, sum(CASE WHEN t.turn = s.turns THEN octet_length(x.body) ELSE 0 END) openBytes
    FROM search_session s JOIN search_turn t ON t.session = s.id JOIN search_turn_text x ON x.rowid = t.rowid WHERE t.turn > 0 GROUP BY s.id ORDER BY bytes`).all();
  const table = {};
  const left = { toIndex: 0, toRemove: 0 };
  let through = 1e12;
  const grow = (id, next) => {
    const s = app.getTurnSession(id);
    const last = app.getTurn(id, s.turns);
    const turn = next ? { ...last, n: s.turns + 1, position: ++through, user: filler[through % filler.length], assistant: '' } : { ...last, assistant: `${last.assistant}\n\n${filler[through % filler.length]}` };
    through += 400;
    return { sessionId: id, report: { from: turn.n, base: s.through, through, turns: [turn] } };
  };
  const series = (name, step, times = TIMES) => {
    table[name] = ms(Array.from({ length: times }, (_, i) => {
      const entry = step(i);
      const [t, answer] = timed(() => (typeof entry === 'function' ? entry() : app.applyTurnReports([entry])));
      left.toIndex += answer.toIndex;
      left.toRemove += answer.toRemove;
      return t;
    }));
  };
  machineLoad();
  const longest = sessions[sessions.length - 1];
  const longOpen = sessions.reduce((a, b) => (b.openBytes > a.openBytes ? b : a));
  const typical = sessions.slice(Math.floor(sessions.length * 0.45), Math.floor(sessions.length * 0.55));
  series('open turn of a middle session grows by 400', (i) => grow(typical[i % typical.length].id, false));
  series(`open turn of the longest session (${MB(longest.bytes)} MB, ${longest.turns} turns) grows`, () => grow(longest.id, false));
  series(`longest open turn (${longOpen.openBytes} bytes, ${longOpen.parts} parts) grows`, () => grow(longOpen.id, false));
  series('new turn of 400 in the longest session', () => grow(longest.id, true));
  series('nothing new', (i) => { const { id } = sessions[(i * 37) % sessions.length]; const s = app.getTurnSession(id); return { sessionId: id, report: { from: s.turns + 1, base: s.through, through: s.through, turns: [] } }; });
  series('title change', (i) => () => app.updateTurnTitle(sessions[(i * 37) % sessions.length].id, `${filler[i % filler.length].slice(0, 80)} ${i}`));
  console.log(`one write each; machine load ${machineLoad()} %; left for the filler: ${JSON.stringify(left)}`);
  console.table(table);

  // A rebuild that finds nothing changed: every turn of the folder with the most text is read back and compared.
  const folder = db.prepare(`SELECT s.folder FROM search_session s JOIN search_turn t ON t.session = s.id JOIN search_turn_text x ON x.rowid = t.rowid
    GROUP BY 1 ORDER BY sum(octet_length(x.body)) DESC LIMIT 1`).pluck().get();
  const entries = db.prepare('SELECT sessionId, through FROM search_session WHERE folder = ?').all(folder).map((s) => ({
    sessionId: s.sessionId, report: { from: 0, base: 0, through: s.through, turns: Array.from({ length: app.getTurnSession(s.sessionId).turns + 1 }, (_, n) => app.getTurn(s.sessionId, n)).filter(Boolean) } }));
  // Every row SQLite wrote on this connection, the index's own tables included.
  const rowsWritten = () => db.prepare('SELECT total_changes()').pluck().get();
  const writtenBefore = rowsWritten();
  const again = Array.from({ length: 3 }, () => timed(() => app.applyTurnReports(entries)));
  const written = rowsWritten() - writtenBefore;
  console.log(`the largest folder again, nothing changed: ${entries.length} sessions, ${again.map(([t]) => Math.round(t)).join(' / ')} ms, rows written ${written}`);

  await runFiller(app, { merge: false });
  const removal = async (name, step) => {
    const [t, answer] = timed(step);
    const { wallS, spent } = await runFiller(app, { merge: false });
    console.log(`${name}: call ${t.toFixed(1)} ms, rows left ${answer.toRemove}, then ${JSON.stringify(ms(spent.removeNext))}, ${wallS} s with the pauses`);
  };
  await removal('delete the longest session', () => app.deleteTurnSession(longest.id));
  await removal('delete a middle session', () => app.deleteTurnSession(typical[0].id));
  await removal('delete the largest folder', () => app.deleteTurnFolder(folder));
  const { wallS, spent } = await runFiller(app);
  console.log(`merge afterwards: ${JSON.stringify(ms(spent.mergeNext))}, ${wallS} s with the pauses`);
  console.log(`out of step: ${JSON.stringify(app.searchIndexRepair[1].inspect())}; machine load ${machineLoad()} %`);
  app.closeDb();
  removeDb(dir, path.join(STORE_DIRS.append, STORE_DB));
}

function query(dir, opts) {
  if (opts.index === 'store') return queryStore(dir);
  const fileOf = (name) => (name === 'app' ? FILES.appCopy : FILES.index(name));
  const known = [...INDEXES, 'app'];
  if (opts.index && !known.includes(opts.index)) throw new Refusal(`--index is one of ${known.join(', ')}, store.`);
  const names = (opts.index ? [opts.index] : known).filter((n) => fs.existsSync(path.join(dir, fileOf(n))));
  if (!names.length) throw new Refusal('Nothing to search: run `build` (or `size` for `app`) first.');
  const terms = drawTerms(dir);
  const table = {};
  for (const name of names) {
    const db = openOwn(dir, fileOf(name), 'build');
    db.pragma('mmap_size=268435456');
    const search = searcher(db, name === 'app');
    const row = table[name] = { firstMs: null };
    let failed = 0;
    for (const [kind, list] of Object.entries(terms)) {
      const times = [];
      const hits = [];
      for (const phrases of list) {
        try {
          const [cold] = timed(() => search(phrases));
          if (row.firstMs === null) row.firstMs = +cold.toFixed(1);
          const [ms, rows] = timed(() => search(phrases));
          times.push(ms);
          hits.push(rows.length);
        } catch { failed++; }   // a damaged index (#959); the message would quote the term
      }
      ascending(times);
      ascending(hits);
      row[kind] = times.length ? `${at(times, 0.5).toFixed(1)} / ${times[times.length - 1].toFixed(1)} (${at(hits, 0.5)})` : '-';
    }
    row.failed = failed;
    db.close();
  }
  console.log(`ms: median / slowest (median of sessions found, at most ${SEARCH_LIMIT}); each term asked twice, the second time counts`);
  console.table(table);
}

function append(dir, opts) {
  const index = opts.index || 'all';
  if (index === 'store') return appendStore(dir);
  if (index !== 'all' && index !== 'main') throw new Refusal('--index is all, main or store.');
  const source = path.join(dir, FILES.index(index));
  if (!fs.existsSync(source)) throw new Refusal('Nothing to append to: run `build` first.');
  removeDb(dir, FILES.append);
  fs.copyFileSync(source, path.join(dir, FILES.append));   // `build` closed it after a checkpoint: one complete file
  const db = new Database(path.join(dir, FILES.append));
  try {
    appPragmas(db);
    const body = db.prepare('SELECT body FROM content WHERE rowid = ?').pluck();
    const unindex = db.prepare('DELETE FROM fts WHERE rowid = ?');
    const update = db.prepare('UPDATE content SET body = ? WHERE rowid = ?');
    const add = db.prepare('INSERT INTO content(body) VALUES(?)');
    const toFts = db.prepare('INSERT INTO fts(rowid,body) VALUES(?,?)');
    const indexBytes = db.prepare('SELECT sum(length(block)) FROM fts_data').pluck();
    const pieces = db.prepare('SELECT substr(body, 100, 400) FROM content WHERE length(body) > 600 ORDER BY rowid LIMIT 500').pluck().all();
    if (!pieces.length) throw new Refusal('The index holds no turn over 600 characters to append from.');
    const lengths = db.prepare('SELECT length(body) FROM content ORDER BY 1').pluck().all();
    const table = {};
    const run = (name, step) => {
      const TIMES = 300;
      const before = indexBytes.get();
      const one = db.transaction(step);
      const times = ascending(Array.from({ length: TIMES }, (_, i) => timed(() => one(i))[0]));
      table[name] = { p50ms: +at(times, 0.5).toFixed(2), p95ms: +at(times, 0.95).toFixed(2), maxMs: +times[TIMES - 1].toFixed(1), indexGrowthMB: MB(indexBytes.get() - before) };
    };
    for (const p of [0.5, 0.99]) {
      const chars = at(lengths, p);
      const ids = db.prepare('SELECT rowid FROM content WHERE length(body) >= ? ORDER BY length(body) LIMIT 40').pluck().all(chars);
      run(`turn at p${p * 100} (${chars} characters) grows by 400`, (i) => {
        const id = ids[i % ids.length];
        const grown = `${body.get(id)}\n${pieces[i % pieces.length]}`;
        unindex.run(id);   // before the text changes: FTS5 takes the entry out by its old text
        update.run(grown, id);
        toFts.run(id, grown);
      });
    }
    run('new turn of 400 characters', (i) => {
      const text = pieces[i % pieces.length];
      toFts.run(add.run(text).lastInsertRowid, text);
    });
    console.log('300 transactions each');
    console.table(table);
    const started = Date.now();
    db.exec("INSERT INTO fts(fts) VALUES('optimize')");
    console.log(`merge afterwards ${seconds(started)} s, index ${MB(indexBytes.get())} MB`);
  } finally {
    db.close();
    removeDb(dir, FILES.append);
  }
}

/** Where two lists of turns first differ, or null. */
function difference(a, b) {
  if (a.length !== b.length) return 'turnCount';
  const tools = (t) => JSON.stringify(Object.entries(t.tools || {}).sort());
  for (let i = 0; i < a.length; i++) {
    if (a[i].n !== b[i].n) return 'number';
    if (a[i].user !== b[i].user) return 'userText';
    if (a[i].assistant !== b[i].assistant) return 'assistantText';
    if (tools(a[i]) !== tools(b[i])) return 'tools';
  }
  return null;
}

function check(opts) {
  const names = [opts.a || 'digest', opts.b || 'script'];
  if (names.some((n) => !Object.hasOwn(TURN_SOURCES, n))) throw new Refusal(`A source is one of ${Object.keys(TURN_SOURCES).join(', ')}.`);
  const every = opts.every === undefined ? 4 : Number(opts.every);
  if (!Number.isInteger(every) || every < 1) throw new Refusal('--every is a whole number from 1.');
  // In the order of a hash: when the time runs out, every store has had its share.
  const sample = [...listTranscripts(), ...listStoreSessions()].filter((_, i) => i % every === 0).map((f) => [hashOf(f.file), f]).sort(([x], [y]) => (x < y ? -1 : 1)).map(([, f]) => f);
  const started = Date.now();
  const table = {};
  let done = 0;
  for (const f of sample) {
    if (Date.now() - started > CHECK_BUDGET_MS) break;
    done++;
    const row = table[`${f.backend}/${f.kind}`] ||= { files: 0, same: 0, turnCount: 0, number: 0, userText: 0, assistantText: 0, tools: 0, notCovered: 0, unreadable: 0 };
    row.files++;
    let buffer;
    // One read for both sources: a live session grows between two.
    if (f.size !== undefined) {
      try { buffer = fs.readFileSync(f.file); } catch { row.unreadable++; continue; }
    }
    if (buffer && buffer.length > 500e6) { row.unreadable++; continue; }   // longer than a string may be
    const [a, b] = names.map((n) => TURN_SOURCES[n].turnsOf(f, buffer));
    if (!a || !b) row.notCovered++;
    else row[difference(a, b) || 'same']++;
  }
  console.log(`${names[0]} against ${names[1]}: ${done} of ${sample.length} sampled files in ${seconds(started)} s; a file counts under its first difference`);
  console.table(table);
}

function clean(dir) {
  let removed = 0;
  let failed = 0;
  for (const name of OWN_FILES) {
    try { fs.unlinkSync(path.join(dir, name)); removed++; } catch (err) { if (err.code !== 'ENOENT') failed++; }
  }
  for (const d of Object.values(STORE_DIRS)) { try { fs.rmdirSync(path.join(dir, d)); } catch { /* not there, or something else is in it */ } }
  console.log(`${removed} files removed${failed ? `, ${failed} could not be removed` : ''}`);
  if (failed) process.exitCode = 1;
}

// --- command line --------------------------------------------------------------------------------------------------------

// Command -> the options it knows. `shard` is what `extract` starts its second process with.
const COMMANDS = {
  files: [files, []],
  extract: [extract, ['out', 'shard']],
  summary: [summary, ['out']],
  size: [size, ['out', 'db']],
  build: [build, ['out', 'index']],
  fill: [fill, ['out']],
  upgrade: [upgrade, ['out', 'db', 'kill', 'again']],
  query: [query, ['out', 'index']],
  append: [append, ['out', 'index']],
  check: [check, ['a', 'b', 'every']],
  clean: [clean, ['out']],
};

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command) { usage(); return; }
  const known = Object.hasOwn(COMMANDS, command) && COMMANDS[command];
  const opts = {};
  for (const arg of rest) {
    const m = /^--([a-z]+)=(.+)$/.exec(arg);
    if (!known || !m || !known[1].includes(m[1])) { usage(); process.exitCode = 1; return; }
    opts[m[1]] = m[2];
  }
  if (!known) { usage(); process.exitCode = 1; return; }
  const [run, options] = known;
  const started = Date.now();
  if (options.includes('out')) await run(outFolder(opts), opts);
  else await run(opts);
  if (opts.shard === undefined) console.log(`${command}: ${seconds(started)} s`);
}

main(process.argv.slice(2)).catch((err) => {
  const line = /measure-search-index\.js:(\d+)/.exec((err && err.stack) || '');
  console.error(err instanceof Refusal ? err.message : `Failed: ${(err && (err.code || err.name)) || 'error'}${line ? ` (line ${line[1]})` : ''}`);
  process.exitCode = 1;
});
