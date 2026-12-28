#!/usr/bin/env node
'use strict';

// Do documentation tools save an agent anything over a whole run (#971, the gate in spec 59)? The same questions go to the
// smallest Claude model twice: with Read, Grep and Glob, and with those plus a prototype of the tools. Nothing in the prompt
// mentions them, the model decides, as it would in a session. `--set=code` asks about the source code instead and compares with
// an external server, attached through the adapter of `measure-code-lookup.js` (index the clone with that script first).
//
//   node scripts/measure-doc-tools.js run --repo=<dir> [--runs=2] [--model=haiku] [--only=<n>] [--hint]
//   node scripts/measure-doc-tools.js run --repo=<dir> --set=code --server=<adapter.js> --work=<dir> [...]
//   node scripts/measure-doc-tools.js serve --repo=<dir>          (the prototype server, started by `run`)
//
// REAL TURNS on the user's own login: questions x 2 x runs short ones. <dir> is a clone of this repository, never this checkout
// (`measure-code-lookup.js prepare` makes one). No session is stored, no user or project settings are read, and the model gets
// no tool that writes or runs anything.
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const readline = require('readline');

// A question, and what a right answer has to contain. Every answer stands in one place of the documentation.
const QUESTIONS = [
  ['How many minutes may a review that one agent asked another agent for run before Switchboard stops it?', /\b(10|ten)\b/i],
  ['Which environment variable lets an unpackaged build of the app write the attention hook?', /SWITCHBOARD_DEV_ATTENTION_HOOK/],
  ['After how many failed fullscreen starts does Claude Code move a machine to its classic renderer?', /\b(2|two)\b/i],
  ['In which issue was the restart of a dev run changed to app.relaunch() followed by app.quit()?', /665/],
  ['Which byte order mark and which line endings does the CSV export of the Stats page write?', /UTF-?8[\s\S]*CRLF|CRLF[\s\S]*UTF-?8/i],
  ['How many questions about access to another project may be outstanding at the same time?', /\b(5|five)\b/i],
  ['With which character may a token of a command in the MCP addon catalog not start?', /@|\bat[- ]sign/i],
  ['How often is an open issues list read again while its sidebar is focused?', /\b(5|five)[ -]?min/i],
];
const names = (...files) => ({ test: (text) => files.every((f) => text.includes(f)) });
const CODE_QUESTIONS = [
  ['Which files under src/ call the function findProjectGroup? List every file, without the one that defines it.', names('project-check-run.js', 'panes-view.js', 'app.js', 'sidebar-sort.js', 'sidebar-events.js', 'project-menu.js')],
  ['Which files under src/ call the function raisesAttention? List every file.', names('statusbar-usage.js', 'away-overview-view.js', 'attention-engine.js', 'native-notifications.js')],
  ['Which files under src/ call the function launchLayer? List every file, without the one that defines it.', names('context-window.js', 'spawn.js', 'dialogs.js', 'skills.js', 'settings.js', 'backends-panel.js')],
  ['How many milliseconds does the app wait by default, when it quits, for the CLI processes it stopped before it ends their process trees?', /3[ ,.]?000/],
  ['After how many milliseconds without a further change does the watcher of the other backends\' stores flush?', /\b600\b/],
  ['Which function finds a switch to or from the alternate screen in the output of a terminal, also when the sequence is cut in two?', /scanAltScreen/],
  ['Which function turns a thrown filesystem error into a sentence for the user, and in which file is it?', /readable-error\.js/],
  ['How many characters may the path of a worktree for a writing task have at most?', /\b200\b/],
];
const CODE = process.argv.includes('--set=code');
const PROMPT = (q) => (CODE ? `${q}\n\nThe answer is in the source code of this repository, under src/. Look it up and answer briefly.`
  : `${q}\n\nThe answer is in the documentation of this repository. Look it up and answer in one sentence.`);

const args = process.argv.slice(2);
const flag = (name, fallback) => (args.find((a) => a.startsWith(`--${name}=`)) || `--${name}=${fallback || ''}`).slice(name.length + 3);
const step = args.find((a) => !a.startsWith('--'));
if (!step || !flag('repo')) {
  console.log('usage: node scripts/measure-doc-tools.js run|serve --repo=<clone> [--runs=2] [--model=haiku] [--only=<n>] [--set=code --server=<adapter.js> --work=<dir> [--arm=tools]] [--hint]');
  process.exit(step ? 1 : 0);
}
const repo = path.resolve(flag('repo'));

// --- the prototype ------------------------------------------------------------------------------------

/** Every section of the Markdown files git knows: a heading and the lines up to the next one. */
function sectionsOf(dir) {
  const files = execFileSync('git', ['-C', dir, 'ls-files', '*.md'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\n').filter(Boolean);
  const out = [];
  for (const file of files) {
    let cur = { file, title: file, level: 0, line: 1, body: [] };
    let fence = false;
    fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      const h = fence ? null : l.match(/^(#{1,6}) (.*)$/);
      if (h) { out.push(cur); cur = { file, title: h[2], level: h[1].length, line: i + 1, body: [] }; } else cur.body.push(l);
    });
    out.push(cur);
  }
  return out.filter((s) => s.level || s.body.join('').trim());
}

function serve() {
  const { DatabaseSync } = require('node:sqlite');
  const sections = sectionsOf(repo);
  const db = new DatabaseSync(':memory:');
  db.exec("create virtual table s using fts5(title, body, tokenize='porter unicode61')");
  const insert = db.prepare('insert into s (rowid, title, body) values (?, ?, ?)');
  db.exec('begin');
  sections.forEach((s, i) => insert.run(i + 1, `${s.title} ${s.file}`, s.body.join('\n')));
  db.exec('commit');
  const find = db.prepare("select rowid as id, snippet(s, 1, '', '', ' … ', 40) as cut from s where s match ? order by bm25(s, 6, 1) limit 5");
  const at = (file, line) => sections.find((s) => s.file === file && s.line === Number(line));
  const tools = {
    searchDocs: {
      description: 'Search the Markdown documentation of this project by words. Answers up to five sections, best first, each with file, line, heading and an excerpt.',
      properties: { query: { type: 'string', description: 'Words to look for.' } }, required: ['query'],
      run: ({ query }) => {
        const words = String(query || '').match(/[\p{L}\p{N}_]+/gu) || [];
        const rows = words.length ? find.all(words.slice(0, 32).map((w) => `"${w}"`).join(' OR ')) : [];
        return rows.map((r) => { const s = sections[r.id - 1]; return `${s.file}:${s.line} ${s.title}\n  ${r.cut.replace(/\s+/g, ' ')}`; }).join('\n') || 'No section holds these words.';
      },
    },
    readDocSection: {
      description: 'Read one section of a documentation file: the text under the heading at that line, up to the next heading.',
      properties: { file: { type: 'string' }, line: { type: 'integer', description: 'The line of the heading, as searchDocs or docOutline gave it.' } }, required: ['file', 'line'],
      run: ({ file, line }) => { const s = at(file, line); return s ? `${s.title}\n${s.body.join('\n').trim()}`.slice(0, 16000) : 'No section starts at this line.'; },
    },
    docOutline: {
      description: 'List the headings of one documentation file with their lines.',
      properties: { file: { type: 'string' } }, required: ['file'],
      run: ({ file }) => sections.filter((s) => s.file === file && s.level).map((s) => `${s.line} ${'#'.repeat(s.level)} ${s.title}`).join('\n') || 'No such documentation file.',
    },
  };
  const answer = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  readline.createInterface({ input: process.stdin }).on('line', (l) => {
    let m;
    try { m = JSON.parse(l); } catch { return; }
    if (m.id === undefined) return;
    if (m.method === 'initialize') answer(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '0' } });
    else if (m.method === 'tools/list') answer(m.id, { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: t.properties, required: t.required }, annotations: { readOnlyHint: true } })) });
    else if (m.method === 'tools/call' && tools[m.params.name]) answer(m.id, { content: [{ type: 'text', text: tools[m.params.name].run(m.params.arguments || {}) }] });
    else answer(m.id, {});
  });
}

// --- the comparison -----------------------------------------------------------------------------------

/** The full path of the CLI. It is started inside a clone, where Windows would look a bare name up first. */
function claudePath() {
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) for (const n of names) {
    const p = path.join(dir, n);
    if (path.isAbsolute(p) && fs.existsSync(p)) return p;
  }
  throw new Error('no claude program on PATH');
}

function ask(program, question, withTools) {
  const servers = !withTools ? {} : { lookup: { command: process.execPath, args: ['--no-warnings', __filename, 'serve', `--repo=${repo}`] } };
  if (withTools && CODE) {
    const work = path.resolve(flag('work'));
    const s = require(path.resolve(flag('server')))({ work, code: path.join(work, 'code'), docs: path.join(work, 'docs') });
    servers.lookup = { command: s.cmd, args: s.args || [], env: s.env || {} };
  }
  const argv = ['-p', PROMPT(question), '--model', flag('model', 'haiku'), '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--setting-sources', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers }), '--tools', 'Read,Grep,Glob',
    '--allowedTools', ['Read', 'Grep', 'Glob', ...(withTools ? ['mcp__lookup'] : [])].join(',')];
  // What a project's instruction file would say. Without it a model may never touch the tools.
  if (withTools && args.includes('--hint')) argv.push('--append-system-prompt', 'To find something in this project, use the tools of the MCP server `lookup` first. Use Grep and Read only when they do not answer.');
  return new Promise((resolve) => {
    const child = spawn(program, argv, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const used = {};
    let end = null;
    const limit = setTimeout(() => child.kill(), 180000);
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      let m;
      try { m = JSON.parse(l); } catch { return; }
      if (m.type === 'assistant') for (const c of (m.message && m.message.content) || []) if (c.type === 'tool_use') used[c.name.replace('mcp__lookup__', '')] = (used[c.name.replace('mcp__lookup__', '')] || 0) + 1;
      if (m.type === 'result') end = m;
    });
    child.on('error', () => { clearTimeout(limit); resolve(null); });
    child.on('close', () => {
      clearTimeout(limit);
      if (!end || end.is_error) return resolve(null);
      const u = end.usage || {};
      resolve({
        read: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), fresh: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        out: u.output_tokens || 0, turns: end.num_turns, usd: end.total_cost_usd || 0, ms: end.duration_ms, answer: String(end.result || ''), used,
      });
    });
  });
}

async function run() {
  if (fs.realpathSync(repo) === fs.realpathSync(path.resolve(__dirname, '..'))) throw new Error('name a clone, not this checkout');
  if (CODE && (!flag('server') || !flag('work'))) throw new Error('--set=code needs --server and --work');
  const program = claudePath();
  const jobs = [];
  (CODE ? CODE_QUESTIONS : QUESTIONS).forEach(([q, right], i) => { if (!flag('only') || Number(flag('only')) === i + 1) for (let n = 0; n < Number(flag('runs', '2')); n++) for (const tools of flag('arm') === 'tools' ? [true] : [false, true]) jobs.push({ i, q, right, tools }); });
  const queue = jobs.slice();
  await Promise.all(Array.from({ length: 4 }, async () => { for (let j = queue.shift(); j; j = queue.shift()) j.r = await ask(program, j.q, j.tools); }));
  for (const j of jobs) console.log(`${String(j.i + 1).padStart(2)} ${j.tools ? 'tools' : 'plain'}  ${j.r ? `${j.right.test(j.r.answer) ? 'right' : 'WRONG'} ${String(j.r.read).padStart(7)} read ${String(j.r.out).padStart(5)} out ${String(j.r.turns).padStart(3)} turns ${(j.r.ms / 1000).toFixed(0).padStart(3)} s  ${JSON.stringify(j.r.used)}${j.right.test(j.r.answer) ? '' : `  ${j.r.answer.slice(0, 160).replace(/\s+/g, ' ')}`}` : 'no result'}`);
  for (const tools of [false, true]) {
    const all = jobs.filter((j) => j.tools === tools);
    if (!all.length) continue;
    const done = all.filter((j) => j.r);
    const mean = (f) => done.reduce((n, j) => n + f(j.r), 0) / (done.length || 1);
    const mid = (f) => { const v = done.map((j) => f(j.r)).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : 0; };
    console.log(`${tools ? 'with the tools' : 'plain         '}: right ${done.filter((j) => j.right.test(j.r.answer)).length}/${all.length}; per run: ${Math.round(mean((r) => r.read))} tokens read (median ${mid((r) => r.read)}), ${Math.round(mean((r) => r.fresh))} of them not cached, ${Math.round(mean((r) => r.out))} written, ${mean((r) => r.turns).toFixed(1)} turns, ${(mean((r) => r.ms) / 1000).toFixed(1)} s, $${mean((r) => r.usd).toFixed(4)}`);
  }
}

if (step === 'serve') serve(); else run().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
