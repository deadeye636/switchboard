#!/usr/bin/env node
'use strict';

// How well does an index answer an agent's questions about this repository, and how much does it make the agent read
// (#971, spec 59)? The same questions go to every option; the answers are checked against the source.
//
//   node scripts/measure-code-lookup.js prepare --work=<dir>
//   node scripts/measure-code-lookup.js grep|own --work=<dir>
//   node scripts/measure-code-lookup.js index|ask --work=<dir> --server=<adapter.js>
//
// `grep` is ripgrep, `own` a prototype: SQLite full text over Markdown sections, no server. Any MCP server over stdio is measured
// through an adapter, a small module that is not part of this repository:
//
//   module.exports = ({ work, code, docs }) => ({
//     name, cmd, args, env,                 // how to start it
//     dirs: [code, docs],                   // what it indexes, and the call that does it:
//     index: (dir) => [tool, arguments],
//     repo: async (call) => ...,            // optional: how the server names the folder, handed to the questions below
//     def, callers, concept, doc: (question, repo) => [tool, arguments],   // each optional
//   });
//
// `prepare` clones HEAD into <dir>/code and copies every Markdown file into <dir>/docs. The copy spells `.claude/` as
// `dot-claude/`, because some servers skip folders that start with a dot, and then the comparison would measure that and not
// the search. Nothing in this checkout is written. Where a server keeps its index is the adapter's business.
//
// What is scored: a caller question counts files under src/ that call the symbol; every other question asks whether an
// expected file is first, or among the first five. Times depend on the machine and on what else runs.
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { stripComments } = require('../test/helpers/strip-comments');

const SYMBOLS = ['writeTextFile', 'launchLayer', 'raisesAttention', 'findProjectGroup', 'renameWithRetry', 'settingsOwnerPath', 'closeStdin', 'scanAltScreen'];
const CONCEPTS = [
  ['decide whether a path lies inside a directory using real paths', ['src/app/path-containment.js']],
  ['stop every CLI process on quit and check that it really stopped', ['src/app/session-shutdown.js', 'src/app/lifecycle.js']],
  ['alternate screen escape sequence split across two chunks', ['src/app/terminal/spawn.js']],
  ['refuse to save when the file changed since it was opened', ['src/app/safe-write.js']],
  ['compact a session while it is idle', ['src/app/idle-maintenance.js']],
  ['find the project group of a path spelled differently', ['src/renderer/lib/project-name.js']],
  ['ask the user before an agent opens a web address', ['src/app/browser-access.js', 'src/app/browser-view.js', 'src/app/consent.js']],
  ['where in the transcript is a search hit', ['src/app/search-place.js', 'src/renderer/lib/search-hit.js']],
];
const RULES = 'dot-claude/rules/';
const DOCS = [
  ['why does a fresh spawn not arm the redraw nudge', [`${RULES}main-process.md`]],
  ['how long may a review run before it is stopped', ['docs/specs/39-review-tool.md']],
  ['why is the -shm file of a WAL database not watched', [`${RULES}main-process.md`, `${RULES}backends.md`, 'docs/specs/11-performance.md']],
  ['which SSH settings are dropped when settings are imported', ['docs/specs/53-ssh-hosts.md', 'docs/settings-reference.md']],
  ['byte order mark in the CSV export of the stats page', ['docs/specs/48-stats-page.md', `${RULES}main-process.md`]],
  ['when does the MCP catalog show a server as installed', ['docs/specs/38-mcp-addon-catalog.md']],
  ['how does a session get access to another project', ['docs/specs/51-cross-project-mcp.md']],
  ['which renderer is used when two panes are visible', [`${RULES}renderer.md`, 'docs/specs/16-panes-mode.md']],
  ['how to add a new database migration', [`${RULES}db.md`]],
  ['how to run an isolated demo instance', ['docs/demo-env.md', 'docs/ai/running-and-data.md', 'docs/ai/driving-the-app.md']],
  ['how are colours of the sidebar customised', ['docs/customizing-colors.md']],
  ['what happens to a detached window when its session ends', ['docs/specs/17-detached-windows.md']],
  ['how is a handoff file named', ['docs/specs/25-handoffs.md', 'docs/handoffs-convention.md', 'docs/specs/29-agent-side-conventions.md']],
  ['how does the app know that Codex is busy', ['docs/specs/09-multi-llm.md', 'docs/specs/05-status-hooks.md', 'docs/multi-llm.md', 'docs/backend-formats.md', 'docs/specs/49-codex-native.md', `${RULES}backends.md`]],
  ['undo after restoring files to an earlier prompt', ['docs/specs/55-restore-files.md']],
  ['when is a session marked as marathon risk', ['docs/specs/28-session-health.md']],
  ['what does the worktree of a writing task allow', ['docs/specs/41-task-sessions.md']],
  ['how to compare the fork with the upstream repository', ['docs/ai/fork-and-porting.md']],
  ['which steps does a release need', ['docs/ai/release.md', 'dot-claude/commands/release.md']],
  ['how does the flow export split a PDF into pages', ['docs/specs/46-session-flow.md', `${RULES}main-process.md`]],
];

const args = process.argv.slice(2);
const flag = (name) => (args.find((a) => a.startsWith(`--${name}=`)) || '').slice(name.length + 3);
const [step] = args.filter((a) => !a.startsWith('--'));
if (!step || !flag('work')) {
  console.log('usage: node scripts/measure-code-lookup.js prepare|grep|own|index|ask --work=<dir> [--server=<adapter.js>]');
  process.exit(step ? 1 : 0);
}
const work = path.resolve(flag('work'));
const CODE = path.join(work, 'code');
const DOC = path.join(work, 'docs');
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
const listed = (dir) => git(dir, 'ls-files').split('\n').filter(Boolean);

function prepare() {
  if (fs.existsSync(CODE) || fs.existsSync(DOC)) throw new Error('the work folder already holds a copy; name a new one');
  fs.mkdirSync(work, { recursive: true });
  execFileSync('git', ['clone', '-q', '--local', '--no-hardlinks', path.resolve(__dirname, '..'), CODE], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const f of listed(CODE).filter((x) => x.endsWith('.md'))) {
    const to = path.join(DOC, f.replace(/^\./, 'dot-'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(CODE, f), to);
  }
  git(DOC, 'init', '-q');
  git(DOC, 'add', '-A');
  console.log(`prepared ${git(CODE, 'log', '-1', '--format=%h').trim()}: ${listed(CODE).length} files, ${listed(DOC).length} Markdown files`);
}

/** The least an MCP client over stdio needs: start, list the tools, call one, stop. */
class Client {
  constructor(command, params, env, cwd) {
    this.child = spawn(command, params, { env: { ...process.env, ...env }, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.waiting = new Map();
    this.id = 0;
    let buffer = '';
    let errors = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      buffer += d;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        const w = this.waiting.get(m.id);
        if (!w || (m.result === undefined && !m.error)) continue;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new Error(JSON.stringify(m.error))); else w.resolve(m.result);
      }
    });
    this.child.stderr.on('data', (d) => { errors = (errors + d).slice(-600); });
    const fail = (e) => { for (const w of this.waiting.values()) w.reject(e); this.waiting.clear(); };
    this.child.on('error', fail);
    this.child.on('exit', (code) => fail(new Error(`the server ended with ${code}: ${errors}`)));
  }

  request(method, params, limitMs = 60000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting.delete(id); reject(new Error(`no answer to ${method} in ${limitMs} ms`)); }, limitMs);
      this.waiting.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async open() {
    const r = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'measure-code-lookup', version: '1' } });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return r;
  }

  async call([name, params], limitMs) {
    const t = performance.now();
    const r = await this.request('tools/call', { name, arguments: params }, limitMs);
    const text = (r.content || []).map((c) => c.text || '').join('\n');
    if (r.isError) throw new Error(text.slice(0, 200));
    return { ms: performance.now() - t, text };
  }

  close() {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.child.kill(); resolve(); }, 3000);
      this.child.once('exit', () => { clearTimeout(t); resolve(); });
      this.child.stdin.end();
    });
  }
}

const STOP = /^(when|where|which|does|have|from|into|that|with|what|because|using|before|after|really)$/i;
const wordsOf = (q) => q.split(/\W+/).filter((w) => w.length > 3 && !STOP.test(w));

/** Plain search as an agent's first try: every longer word of the question, three lines a file, cut at 250 lines. */
function grepOption() {
  // Started in the work folder and never in a copy: Windows looks a bare program name up in the current folder first.
  const rg = (...a) => {
    const t = performance.now();
    let text;
    try { text = execFileSync('rg', ['--sort', 'path', ...a], { cwd: work, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { if (e.code === 'ENOENT') throw e; text = e.stdout || ''; }
    return { ms: performance.now() - t, text: text.replaceAll('\\', '/').replace(/^(?:code|docs)\//gm, '').split('\n').slice(0, 250).join('\n') };
  };
  return {
    def: (s) => rg('-n', `function ${s}\\b|${s}\\s*=`, 'code/src', '-g', '*.js'),
    callers: (s) => rg('-n', `\\b${s}\\(`, 'code/src', '-g', '*.js'),
    concept: (q) => rg('-n', '-i', '-m', '3', wordsOf(q).join('|'), 'code/src', '-g', '*.js'),
    doc: (q) => rg('-n', '-i', '-m', '3', wordsOf(q).join('|'), 'docs', '-g', '*.md'),
  };
}

/** The prototype of an own documentation reader: a section is a heading and the text up to the next one. */
function ownOption() {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec("create virtual table s using fts5(file unindexed, title, body, line unindexed, tokenize='porter unicode61')");
  const insert = db.prepare('insert into s values (?, ?, ?, ?)');
  const t = performance.now();
  let count = 0;
  db.exec('begin');
  for (const f of listed(DOC)) {
    let title = f, body = [], at = 1, fence = false;
    const flush = () => { if (body.join('').trim()) { insert.run(f, title, body.join('\n'), at); count++; } };
    fs.readFileSync(path.join(DOC, f), 'utf8').split('\n').forEach((l, i) => {
      if (/^\s*```/.test(l)) fence = !fence;
      if (!fence && /^#{1,6} /.test(l)) { flush(); title = l.replace(/^#+ /, ''); body = []; at = i + 1; } else body.push(l);
    });
    flush();
  }
  db.exec('commit');
  console.log(`own    index: ${count} sections in ${Math.round(performance.now() - t)} ms, in memory`);
  const find = db.prepare("select file, title, line, snippet(s, 2, '', '', ' … ', 24) as cut from s where s match ? order by bm25(s, 0, 6, 1) limit 5");
  return {
    doc: (q) => {
      const from = performance.now();
      const rows = find.all(wordsOf(q).map((w) => `"${w}"`).join(' OR '));
      return { ms: performance.now() - from, text: rows.map((r) => `${r.file}:${r.line} ${r.title}\n  ${r.cut.replace(/\s+/g, ' ')}`).join('\n') };
    },
  };
}

/** The files an answer names, in its order. Undoes the servers' own list compression: `@1=dir/` legends, and `project.a.b:` group heads. */
function filesIn(text, known, dotted) {
  const legend = Object.fromEntries([...text.matchAll(/^(@\d+)=(\S+)$/gm)].map((m) => [m[1], m[2]]));
  const plain = text
    .replace(/(@\d+),([\w.-]+\.(?:js|md))/g, (m, d, f) => (legend[d] || d) + f)
    .replace(/(?<=,)((?:src|test|scripts|docs)\/[\w./-]*\/),([\w.-]+\.(?:js|md))/g, '$1$2')
    .replace(/(@\d+)(?=,)/g, (m, d) => legend[d] || d)
    .replace(/^(lookup-\w+\.\S+):$/gm, '$1.');
  const out = [];
  const add = (f) => { if (known.has(f) && !out.includes(f)) out.push(f); };
  for (const line of plain.split(/\n|(?="(?:file|doc_path)":)/)) {
    const hits = line.match(/(?:[\w.-]+\/)+[\w.@-]+\.(?:js|md)|\b[A-Z]+\.md/g);
    if (hits) { hits.forEach((h) => add(h.replace(/^\.\//, ''))); continue; }
    const q = (line.trim().match(/^lookup-\w+\.(\S+)/) || [])[1];
    const hit = q && dotted.find(([d]) => q === d || q.startsWith(`${d}.`));
    if (hit) add(hit[1]);
  }
  return out;
}

function truth() {
  const src = listed(CODE).filter((f) => f.startsWith('src/') && f.endsWith('.js'));
  const lines = new Map(src.map((f) => [f, stripComments(fs.readFileSync(path.join(CODE, f), 'utf8')).split('\n')]));
  const out = {};
  for (const s of SYMBOLS) {
    const def = new RegExp(`function ${s}\\(|\\b${s} = (?:function|\\()`);
    const call = new RegExp(`\\b${s}\\(`);
    out[s] = {
      def: src.filter((f) => lines.get(f).some((l) => def.test(l))),
      callers: src.filter((f) => lines.get(f).some((l) => call.test(l) && !def.test(l))),
    };
  }
  return out;
}

async function ask(name, answer) {
  const files = [...new Set([...listed(CODE), ...listed(DOC)])];
  const known = new Set(files);
  const dotted = files.filter((f) => /\.(js|md)$/.test(f)).map((f) => [f.replace(/\.(js|md)$/, '').replaceAll('/', '.'), f]).sort((a, b) => b[0].length - a[0].length);
  const right = truth();
  const kinds = {
    def: SYMBOLS.map((s) => [s, right[s].def]), callers: SYMBOLS.map((s) => [s, right[s].callers]), concept: CONCEPTS, doc: DOCS,
  };
  for (const [kind, questions] of Object.entries(kinds)) {
    if (!answer[kind]) continue;
    let chars = 0, ms = 0, first = 0, five = 0, found = 0, wanted = 0, extra = 0, failed = 0;
    const missed = [];
    for (const [q, want] of questions) {
      let r;
      try { r = await answer[kind](q); } catch (e) { if (e.code === 'ENOENT') throw e; failed++; missed.push(q); continue; }
      const got = filesIn(r.text, known, dotted);
      chars += r.text.length;
      ms += r.ms;
      if (kind === 'callers') {
        const inSrc = got.filter((f) => f.startsWith('src/'));
        const lost = want.filter((f) => !inSrc.includes(f));
        wanted += want.length;
        found += want.length - lost.length;
        extra += inSrc.filter((f) => !want.includes(f) && !right[q].def.includes(f)).length;
        if (lost.length) missed.push(`${q}: ${lost.join(', ')}`);
      } else {
        const rank = got.findIndex((f) => want.includes(f));
        if (rank === 0) first++;
        if (rank >= 0 && rank < 5) five++; else missed.push(q);
      }
    }
    const n = questions.length;
    const score = kind === 'callers' ? `found ${found}/${wanted}, wrong ${extra}` : `first ${first}/${n}, in five ${five}/${n}`;
    console.log(`${name.padEnd(8)} ${kind.padEnd(8)} ${score.padEnd(26)} ${String(Math.round(chars / n)).padStart(6)} characters, ${Math.round(ms / n)} ms${failed ? `, ${failed} failed` : ''}`);
    for (const m of missed) console.log(`         missed: ${m}`);
  }
}

async function main() {
  if (step === 'prepare') return prepare();
  if (step === 'grep') return ask('grep', grepOption());
  if (step === 'own') return ask('own', ownOption());
  if (!['index', 'ask'].includes(step) || !flag('server')) throw new Error('unknown step, or no --server; run without arguments for the usage');
  const s = require(path.resolve(flag('server')))({ work, code: CODE, docs: DOC });
  const client = new Client(s.cmd, s.args || [], s.env || {}, work);
  const started = await client.open();
  if (step === 'index') {
    const { tools } = await client.request('tools/list', {});
    console.log(`${s.name} ${started.serverInfo.version}: ${tools.length} tools, ${JSON.stringify(tools).length} characters of definitions`);
    for (const dir of s.dirs) console.log(`  ${path.basename(dir)}: indexed in ${Math.round((await client.call(s.index(dir), 170000)).ms)} ms`);
  } else {
    const repo = s.repo ? await s.repo((c) => client.call(c)) : null;
    const answer = {};
    for (const kind of ['def', 'callers', 'concept', 'doc']) if (s[kind]) answer[kind] = (q) => client.call(s[kind](q, repo));
    await ask(s.name, answer);
  }
  await client.close();
}

main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
