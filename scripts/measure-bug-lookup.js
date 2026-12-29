#!/usr/bin/env node
'use strict';

// Does a code index help an agent find the files a bug report leads to, in a large repository it does not know (#971, spec 59)?
// The reports are real issues of a public repository, the right answer is the source files their fix changed. The smallest
// Claude model gets the report with Read, Grep and Glob, and with those plus one external server and one sentence that says to
// use it, as an instruction file would.
//
//   node scripts/measure-bug-lookup.js prepare --work=<dir> --repo=<owner/name> --since=<yyyy-mm-dd> --fix=<regex> --source=<regex> [--not=<regex>] [--base=<commit>]
//   node scripts/measure-code-lookup.js index --work=<dir> --server=<adapter.js>
//   node scripts/measure-bug-lookup.js run --work=<dir> --arm=<name> [--server=<adapter.js>|--say=<sentence>] [--runs=4] [--lanes=4] [--model=haiku]
//   node scripts/measure-bug-lookup.js report --work=<dir>
//
// `prepare` clones the repository without file history from <since> on, exports its oldest commit (or --base) to <dir>/code (no `.git`, so the
// fix is not in reach) and takes the first eight fixes that follow by a fixed rule: the subject matches --fix, two to six files
// match --source and not --not, all of them exist in the export, and a reported issue belongs to it that names none of them.
// It asks GitHub through `gh`. `run` appends to <dir>/results.jsonl; the arm without --server and --say is the baseline and is called `plain`.
// `--say` adds a sentence to the system prompt and nothing else.
//
// REAL TURNS on the user's own login: eight a run and arm. No session is stored, no user or project settings are read, and the
// model gets no tool that writes or runs anything. A report is text from the internet and goes into the prompt as data.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');

const args = process.argv.slice(2);
const flag = (name, fallback) => (args.find((a) => a.startsWith(`--${name}=`)) || `--${name}=${fallback || ''}`).slice(name.length + 3);
const step = args.find((a) => !a.startsWith('--'));
if (!step || !flag('work')) {
  console.log('usage: node scripts/measure-bug-lookup.js prepare|run|report --work=<dir> (options: see the header)');
  process.exit(step ? 1 : 0);
}
const work = path.resolve(flag('work'));
const CODE = path.join(work, 'code');
const TASKS = path.join(work, 'tasks.json');
const RESULTS = path.join(work, 'results.jsonl');
const COUNT = 8;
const MAX_REPORT = 5000;

function prepare() {
  if (fs.existsSync(CODE)) throw new Error('the work folder already holds a copy; name a new one');
  const slug = flag('repo');
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || !flag('since') || !flag('fix') || !flag('source')) throw new Error('--repo, --since, --fix and --source are needed');
  fs.mkdirSync(CODE, { recursive: true });
  const clone = path.join(work, 'clone');
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
  const gh = (...a) => { try { return JSON.parse(execFileSync('gh', [...a, '-R', slug], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; } };
  git('clone', '-q', '--filter=blob:none', '--single-branch', '--no-checkout', `--shallow-since=${flag('since')}`, `https://github.com/${slug}.git`, clone);
  const base = flag('base') || git('-C', clone, 'rev-list', '--reverse', 'HEAD').split('\n')[0];
  const there = new Set(git('-C', clone, 'ls-tree', '-r', '--name-only', base).split('\n'));
  const fix = new RegExp(flag('fix'));
  const source = new RegExp(flag('source'));
  const not = flag('not') ? new RegExp(flag('not')) : null;
  const closes = (text) => (String(text || '').match(/(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?):? #(\d+)/i) || [])[1];
  const tasks = [];
  for (const e of git('-C', clone, 'log', '--reverse', '--name-only', '--format=%x01%s%x02%b%x02', `${base}..HEAD`).split('\x01').slice(1)) {
    const [subject, body, files] = e.split('\x02');
    if (!fix.test(subject)) continue;
    const want = files.split('\n').filter((f) => f && source.test(f) && !(not && not.test(f)));
    if (want.length < 2 || want.length > 6 || !want.every((f) => there.has(f))) continue;
    const pr = (subject.match(/\(#(\d+)\)/) || [])[1];
    const change = !closes(body) && pr ? gh('pr', 'view', pr, '--json', 'closingIssuesReferences,body') : null;
    const nr = closes(body) || (change && (String((change.closingIssuesReferences[0] || {}).number || '') || closes(change.body)));
    const issue = nr && !tasks.some((t) => t.nr === nr) && gh('issue', 'view', nr, '--json', 'title,body');
    if (!issue) continue;
    const text = `${issue.title}\n\n${issue.body}`.replace(/<!--[\s\S]*?-->/g, '').slice(0, MAX_REPORT);
    if (text.length < 200 || want.some((f) => text.includes(path.posix.basename(f)))) continue;
    tasks.push({ nr, want, text });
    if (tasks.length === COUNT) break;
  }
  const tar = path.join(work, 'code.tar');
  git('-C', clone, 'archive', '-o', tar, base);
  execFileSync(process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar', ['-xf', tar, '-C', CODE], { cwd: work, stdio: 'ignore' });
  fs.writeFileSync(TASKS, JSON.stringify({ slug, base, tasks }, null, 1));
  console.log(`${slug} at ${base.slice(0, 8)}: ${tasks.length} reports (${tasks.map((t) => t.nr).join(', ')})`);
}

/** The full path of the CLI: it is started inside the export, where Windows would look a bare name up first. */
function claudePath() {
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const hit = (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, name)).find((p) => path.isAbsolute(p) && fs.existsSync(p));
  if (!hit) throw new Error('no claude program on PATH');
  return hit;
}

function ask(program, task, server) {
  const prompt = 'A user of this project reported the bug below. Find the source files that have to be changed to fix it. Do not fix it. Look at the source code in the '
    + `current folder.\nEnd your answer with one line per file, at most five, most likely first, in exactly this form:\nFILE: path/from/the/project/root\n\n<report>\n${task.text}\n</report>`;
  const servers = server ? { lookup: { command: server.cmd, args: server.args || [], env: server.env || {} } } : {};
  const argv = ['-p', prompt, '--model', flag('model', 'haiku'), '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', '',
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers }), '--tools', 'Read,Grep,Glob', '--allowedTools', ['Read', 'Grep', 'Glob', ...(server ? ['mcp__lookup'] : [])].join(',')];
  const say = server ? 'To find something in this project, use the tools of the MCP server `lookup` first. Use Grep and Read only when they do not answer.' : flag('say');
  if (say) argv.push('--append-system-prompt', say);
  return new Promise((resolve) => {
    const child = spawn(program, argv, { cwd: CODE, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let end = null, asked = 0, own = 0;
    const limit = setTimeout(() => child.kill(), 240000);
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      let m;
      try { m = JSON.parse(l); } catch { return; }
      if (m.type === 'assistant') for (const c of (m.message && m.message.content) || []) if (c.type === 'tool_use') { if (c.name.startsWith('mcp__')) asked++; else own++; }
      if (m.type === 'result') end = m;
    });
    child.on('error', () => { clearTimeout(limit); resolve(null); });
    child.on('close', () => {
      clearTimeout(limit);
      if (!end || end.is_error) return resolve(null);
      const u = end.usage || {};
      const files = [...String(end.result).matchAll(/^\W*FILE:\W*([^\s`*]+)/gm)].map((m) => m[1].replace(/\\/g, '/').replace(/^\.\//, '')).slice(0, 5);
      const same = (f, w) => f === w || f.endsWith(`/${w}`);
      resolve({
        first: files.length > 0 && task.want.some((w) => same(files[0], w)), found: task.want.filter((w) => files.some((f) => same(f, w))).length, want: task.want.length, asked, own,
        read: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), out: u.output_tokens || 0, turns: end.num_turns, usd: end.total_cost_usd || 0, ms: end.duration_ms,
      });
    });
  });
}

async function run() {
  const { tasks } = JSON.parse(fs.readFileSync(TASKS, 'utf8'));
  const server = flag('server') ? require(path.resolve(flag('server')))({ work, code: CODE, docs: path.join(work, 'docs') }) : null;
  const arm = server ? flag('arm', server.name) : flag('say') ? flag('arm', 'say') : 'plain';
  const program = claudePath();
  const queue = [];
  for (let n = 0; n < Number(flag('runs', '4')); n++) queue.push(...tasks);
  await Promise.all(Array.from({ length: Number(flag('lanes', '4')) }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) fs.appendFileSync(RESULTS, `${JSON.stringify({ arm, nr: t.nr, r: await ask(program, t, server) })}\n`);
  }));
  report();
}

/** Means per arm, and each arm against the baseline: per task first, with a 95 % range from drawing the tasks again. */
function report() {
  const rows = fs.readFileSync(RESULTS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const mean = (v) => v.reduce((a, b) => a + b, 0) / (v.length || 1);
  const value = { first: (r) => (r.first ? 100 : 0), found: (r) => 100 * r.found / r.want, read: (r) => r.read, usd: (r) => r.usd };
  const arms = [...new Set(rows.map((x) => x.arm))].sort((a, b) => (a === 'plain' ? -1 : b === 'plain' ? 1 : a.localeCompare(b)));
  const nrs = [...new Set(rows.map((x) => x.nr))];
  for (const arm of arms) {
    const all = rows.filter((x) => x.arm === arm);
    const ok = all.filter((x) => x.r).map((x) => x.r);
    const m = (f) => mean(ok.map(f));
    console.log(`${arm.padEnd(6)} ${ok.length}/${all.length} runs: first file right ${m(value.first).toFixed(0)} %, files found ${m(value.found).toFixed(0)} %, ${Math.round(m(value.read))} tokens read, ${m((r) => r.turns).toFixed(1)} turns, `
      + `${(m((r) => r.ms) / 1000).toFixed(0)} s, $${m(value.usd).toFixed(4)}; ${m((r) => r.asked).toFixed(1)} server and ${m((r) => r.own).toFixed(1)} own calls`);
    if (arm === 'plain' || !arms.includes('plain')) continue;
    for (const [k, f] of Object.entries(value)) {
      const of = (a, nr) => rows.filter((x) => x.arm === a && x.nr === nr && x.r).map((x) => f(x.r));
      const pairs = nrs.map((nr) => [of(arm, nr), of('plain', nr)]).filter(([x, y]) => x.length && y.length).map(([x, y]) => [mean(x), mean(y)]);
      const share = k === 'read' || k === 'usd';
      const diff = (p) => (share ? 100 * (mean(p.map((x) => x[0])) / mean(p.map((x) => x[1])) - 1) : mean(p.map((x) => x[0])) - mean(p.map((x) => x[1])));
      const drawn = Array.from({ length: 4000 }, () => diff(pairs.map(() => pairs[Math.floor(Math.random() * pairs.length)]))).sort((a, b) => a - b);
      console.log(`       ${k.padEnd(5)} ${diff(pairs).toFixed(1)} ${share ? '%' : 'points'} against plain (95 %: ${drawn[100].toFixed(1)} to ${drawn[3899].toFixed(1)}), ${pairs.length} tasks`);
    }
  }
}

if (step === 'prepare') prepare();
else if (step === 'report') report();
else if (step === 'run') run().catch((e) => { console.error(e.message); process.exit(1); });
else throw new Error('unknown step');
