#!/usr/bin/env node
'use strict';

// Which instruction files does Claude load when CLAUDE_CONFIG_DIR is set (#926)? The answer is the memory-file list
// of a `get_context_usage` control request, so no model turn runs and no credentials are needed. A stand-in home
// (HOME / USERPROFILE) holds a global CLAUDE.md that imports another file, and a rule; the real ~/.claude is never
// read or written. Four cases: no config directory, an empty one, one whose CLAUDE.md imports the home's files, and
// one whose `rules` folder is a link to the home's (a directory junction on Windows, a symlink elsewhere), and an empty
// one with the project INSIDE the stand-in home.
//
// That last case is why the work folder must lie outside your real home: Claude walks up from the project and loads
// the `.claude/CLAUDE.md` and `.claude/rules` of every folder above it as project memory, config directory or not. A
// work folder under the system temp directory (which on Windows is inside the home) would read your real ~/.claude
// that way and mix it into every answer.
//
//   node scripts/measure-claude-config-dir.js --dir <folder outside your home> <claude executable> [<another> ...]
//
// Prints one line per executable and case, naming the loaded files relative to the case folder. Everything is
// written under a fresh folder inside --dir and removed at the end. The cases added for #938 cover a rule with a
// `paths:` header, a link inside the store's own `rules`, and what the app writes for the levels `read` and `shared`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function write(p, text) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }

function layout(base, name, setup, projectInHome) {
  const root = path.join(base, name);
  const home = path.join(root, 'home');
  write(path.join(home, '.claude', 'CLAUDE.md'), 'MARKER-GLOBAL\n@./nested.md\n');
  write(path.join(home, '.claude', 'nested.md'), 'MARKER-NESTED\n');
  write(path.join(home, '.claude', 'rules', 'r1.md'), 'MARKER-RULE\n');
  write(path.join(home, '.claude', 'rules', 'scoped.md'), '---\npaths:\n  - "nowhere/*.md"\n---\nMARKER-SCOPED\n');
  write(path.join(home, '.claude', 'rules', 'sub', 'r2.md'), 'MARKER-SUB\n');
  const cfg = path.join(root, 'cfg');
  const proj = projectInHome ? path.join(home, 'work', 'proj') : path.join(root, 'proj');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  if (setup) setup({ home, cfg });
  return { root, home, cfg, proj };
}

function run(exe, { root, home, cfg, proj }, useCfg) {
  return new Promise((resolve) => {
    // The probe must not inherit the caller's Claude session or keys (docs/ai/driving-the-app.md).
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC/.test(k)) env[k] = v;
    env.HOME = home;
    env.USERPROFILE = home;
    if (useCfg) env.CLAUDE_CONFIG_DIR = cfg;
    const child = spawn(exe, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      { cwd: proj, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let err = '';
    let settled = false;
    const done = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); child.kill(); } catch { /* already gone */ }
      resolve(answer);
    };
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.type !== 'control_response' || !m.response || m.response.request_id !== 'ctx') continue;
        if (m.response.subtype === 'error') { done(`error: ${m.response.error}`); continue; }
        const files = ((m.response.response || {}).memoryFiles || []).map((f) => path.relative(root, f.path || '').replace(/\\/g, '/'));
        done(files.join(', ') || '(none)');
      }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => done(`spawn failed: ${e.code || e.message}`));
    child.on('exit', (code) => done(`exited ${code} before answering: ${err.split('\n')[0].slice(0, 160)}`));
    const timer = setTimeout(() => done('no answer within 60 s'), 60000);
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } }) + '\n');
    setTimeout(() => {
      if (!settled) child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'ctx', request: { subtype: 'get_context_usage' } }) + '\n');
    }, 3000);
  });
}

const applyLevel = (level, home, cfg) => require('../src/backends/claude/global-instructions')
  .apply({ level, store: cfg, home: path.join(home, '.claude') });

const CASES = [
  ['no CLAUDE_CONFIG_DIR', null, false],
  ['config dir, empty', null, true],
  ['config dir, imports', ({ cfg }) => write(path.join(cfg, 'CLAUDE.md'), 'MARKER-CFG\n@~/.claude/CLAUDE.md\n@~/.claude/rules/r1.md\n'), true],
  ['config dir, linked rules', ({ home, cfg }) => {
    write(path.join(cfg, 'CLAUDE.md'), 'MARKER-CFG\n@~/.claude/CLAUDE.md\n');
    fs.symlinkSync(path.join(home, '.claude', 'rules'), path.join(cfg, 'rules'), 'junction');
  }, true],
  // #938: a rule with a `paths:` header, imported and through a link that is one folder INSIDE the store's own `rules`.
  ['config dir, scoped import', ({ cfg }) => write(path.join(cfg, 'CLAUDE.md'), '@~/.claude/rules/scoped.md\n'), true],
  ['config dir, link inside rules', ({ home, cfg }) => {
    write(path.join(cfg, 'rules', 'own.md'), 'MARKER-OWN\n');
    fs.symlinkSync(path.join(home, '.claude', 'rules'), path.join(cfg, 'rules', 'global'), 'junction');
  }, true],
  ['config dir, copied rules', ({ home, cfg }) => {
    fs.cpSync(path.join(home, '.claude', 'rules'), path.join(cfg, 'rules', 'global'), { recursive: true });
  }, true],
  // What the app itself writes for the two levels of `isolatedGlobalInstructions`.
  ['level read', ({ home, cfg }) => applyLevel('read', home, cfg), true],
  ['level shared', ({ home, cfg }) => applyLevel('shared', home, cfg), true],
  ['config dir, project in home', null, true, true],
];

const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--dir');
  const dir = at >= 0 ? args.splice(at, 2)[1] : null;
  const exes = args;
  if (!dir || !exes.length) {
    console.error('usage: node scripts/measure-claude-config-dir.js --dir <folder outside your home> <claude executable> [...]');
    process.exit(2);
  }
  if (inside(dir, os.homedir())) {
    console.error('--dir lies inside your home; Claude would read your real ~/.claude as the memory of a parent folder.');
    process.exit(2);
  }
  fs.mkdirSync(dir, { recursive: true });
  const base = fs.mkdtempSync(path.join(dir, 'sb-claude-config-dir-'));
  try {
    for (const exe of exes) {
      // Three at a time: each case has a home of its own, and a CLI start is mostly waiting.
      const answers = [];
      const queue = [...CASES.entries()];
      await Promise.all(Array.from({ length: 3 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const [i, [, setup, useCfg, projectInHome]] = next;
          const l = layout(path.join(base, String(exes.indexOf(exe))), `case${i}`, setup, projectInHome);
          answers[i] = await run(exe, l, useCfg);
        }
      }));
      CASES.forEach(([name], i) => console.log(`${path.basename(exe)} #${exes.indexOf(exe)}  ${name.padEnd(30)} ${answers[i]}`));
    }
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* a child may still hold a file; the OS clears temp */ }
  }
}

main();
