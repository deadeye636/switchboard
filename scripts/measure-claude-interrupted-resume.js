#!/usr/bin/env node
'use strict';

// What Claude writes when it resumes a session that was killed during a tool call (#929). In the test folder it runs
// a -p turn that calls Bash with `sleep 30`, kills the process tree once the call started (taskkill, Windows), resumes
// with a short prompt, and prints the user and system lines of the resume's stream and every transcript line the resume
// added (type, flags, first words). Two short turns on the smallest model; the session stays in the folder's store.
//
//   node scripts/measure-claude-interrupted-resume.js <claude executable> <test folder>
//
// The findings are in docs/backend-formats.md (Claude).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const [exe, proj] = process.argv.slice(2);
if (!exe || !proj) { console.error('usage: node scripts/measure-claude-interrupted-resume.js <claude executable> <test folder>'); process.exit(2); }
const MODEL = 'claude-haiku-4-5';
fs.mkdirSync(proj, { recursive: true });
const store = path.join(os.homedir(), '.claude', 'projects', path.resolve(proj).replace(/[^A-Za-z0-9]/g, '-'));

function env() {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC/.test(k)) e[k] = v;
  return e;
}

function describe(o) {
  const c = o.message && o.message.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.type === 'text' ? b.text : b.type === 'tool_result' ? '[tool_result ' + String(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 60) + ']' : b.type === 'tool_use' ? '[tool_use ' + b.name + ']' : '[' + b.type + ']').join(' ') : (o.content || o.summary || '');
  const flags = Object.keys(o).filter((k) => /^is[A-Z]|^(subtype|level|origin|promptSource|toolUseResult|sourceToolUseID)$/.test(k) && o[k] !== false && o[k] != null).map((k) => k + '=' + JSON.stringify(o[k]).slice(0, 40));
  return `${o.type}${o.message && o.message.role ? '/' + o.message.role : ''} {${flags.join(' ')}} ${String(text).replace(/\s+/g, ' ').slice(0, 160)}`;
}

(async () => {
  // 1. start and kill mid-call
  const sid = await new Promise((resolve) => {
    const child = spawn(exe, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', MODEL, '--allowedTools', 'Bash'],
      { cwd: proj, env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let id = null;
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.session_id) id = o.session_id;
        if (o.type === 'assistant' && ((o.message && o.message.content) || []).some((b) => b.type === 'tool_use' && b.name === 'Bash')) {
          setTimeout(() => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, 2500);
        }
      }
    });
    // A model that never calls Bash leaves nothing to kill: the run ends on its own after a bound instead of hanging.
    const bound = setTimeout(() => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, 120000);
    child.on('exit', () => { clearTimeout(bound); resolve(id); });
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Run the shell command `sleep 30` with the Bash tool, then reply DONE.' } }) + '\n');
  });
  if (!sid) { console.error('The first turn named no session; nothing to resume.'); process.exit(1); }
  const file = path.join(store, sid + '.jsonl');
  const before = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  console.log('session', sid.slice(0, 8), 'lines before resume', before);

  // 2. resume with a prompt
  const r = spawnSync(exe, ['-p', '--resume', sid, '--model', MODEL, '--output-format', 'stream-json', '--verbose', 'Reply with the single word OK.'],
    { cwd: proj, env: env(), encoding: 'utf8', input: '', timeout: 120000 });
  const streamUsers = r.stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((o) => o && (o.type === 'user' || (o.type === 'system' && !/hook_|init/.test(o.subtype || ''))));
  console.log('--- stream lines (user/system) of the resume:');
  for (const o of streamUsers) console.log('  ' + describe(o));
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  console.log('--- transcript lines the resume added:');
  for (const o of lines.slice(before)) console.log('  ' + describe(o));
  console.log('store:', path.basename(store));
})();
