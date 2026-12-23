#!/usr/bin/env node
'use strict';

// How large and how fast is a search index that holds whole sessions, one entry per turn (#951)? Reads the Claude, Codex
// and Pi transcripts, builds prototype indexes from them and times queries and appends. It also measures the app's own
// database, on a copy. Hermes and agy keep their sessions in databases and are covered by `check` alone.
//
//   node scripts/measure-search-index.js <command> --out=<dir> [options]      (no argument prints the commands)
//
// Usual order: extract, summary, build, query, append, clean. `size` adds the app's index of today, `check` compares two
// ways of reading turns.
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
const INDEXES = ['all', 'main', 'today'];
const SIDECARS = ['', '-wal', '-shm', '-journal'];
const OWN_FILES = [...SHARDS.map(FILES.extract), ...INDEXES.map(FILES.index), FILES.appCopy, FILES.append]
  .flatMap((name) => SIDECARS.map((s) => name + s));

/** A refusal in this script's own words. Its message is printed; any other error's is not, it may quote a path. */
class Refusal extends Error {}

function usage() {
  console.log(`Usage: node scripts/measure-search-index.js <command> [options]

  files                                 transcripts per store: count, size. Reads no content
  extract --out=<dir>                   read every transcript into <dir>, one row per turn (two processes, shows progress)
  summary --out=<dir>                   volume of the extract: sessions, turns, text, lengths against the index limits
  size    --out=<dir> --db=<file>       copy an app database into <dir> and report its size and its search tables
  build   --out=<dir> [--index=<name>]  build an index: all (default), main (no subagents) or today (the texts the app
                                        has indexed now, from the copy \`size\` made)
  query   --out=<dir> [--index=<name>]  time searches on one index, or on every one there is; \`app\` is the copy itself
  append  --out=<dir> [--index=<name>]  time growing sessions on a scratch copy of index all (default) or main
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

function query(dir, opts) {
  const fileOf = (name) => (name === 'app' ? FILES.appCopy : FILES.index(name));
  const known = [...INDEXES, 'app'];
  if (opts.index && !known.includes(opts.index)) throw new Refusal(`--index is one of ${known.join(', ')}.`);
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
  if (index !== 'all' && index !== 'main') throw new Refusal('--index is all or main.');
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
