#!/usr/bin/env node
'use strict';

// How a message sent mid-turn arrives on claude -p's stream (#934): during a long Bash call and right after a Skill
// call starts, each a fresh session. Prints every user line with its flags (isSynthetic, isReplay, isMeta, …), the
// tool calls and the results, so a change in how Claude relays such a message shows. Writes a project skill
// (.claude/skills/probe-skill) into the folder it is given. Costs two short turns per run on the model named; the
// relay the note describes depends on the model generation, so pass the one to ask about.
//
//   node scripts/measure-claude-midturn.js <claude executable> <test folder> <model> <off|on>
//
// `off` sets DISABLE_TELEMETRY=1 and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1. The findings are in
// docs/backend-formats.md (Claude).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const [exe, proj, model, telemetry] = process.argv.slice(2);
if (!exe || !proj || !model) { console.error('usage: node scripts/measure-claude-midturn.js <claude executable> <test folder> <model> <off|on>'); process.exit(2); }
fs.mkdirSync(path.join(proj, '.claude', 'skills', 'probe-skill'), { recursive: true });
fs.writeFileSync(path.join(proj, '.claude', 'skills', 'probe-skill', 'SKILL.md'),
  '---\nname: probe-skill\ndescription: A probe skill. Use it when asked to use the probe skill.\n---\nSKILL-TEXT-MARKER: reply with the word PROBED and nothing else.\n');

function env() {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC/.test(k)) e[k] = v;
  if (telemetry === 'off') { e.DISABLE_TELEMETRY = '1'; e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'; }
  return e;
}

const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';

function run(name, first, trigger, second) {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
      '--model', model, '--allowedTools', 'Bash,Skill', '--permission-mode', 'default'];
    const child = spawn(exe, args, { cwd: proj, env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let sent = false;
    let results = 0;
    const log = [];
    const t = setTimeout(() => child.kill(), 180000);
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'user') {
          const c = o.message && o.message.content;
          const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.type === 'text' ? b.text : b.type === 'tool_result' ? '[tool_result ' + String(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 40) + ']' : '[' + b.type + ']').join(' ') : '');
          const flags = ['isSynthetic', 'isReplay', 'isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'priority', 'origin', 'promptSource', 'parent_tool_use_id']
            .filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== false).map((k) => `${k}=${JSON.stringify(o[k])}`);
          log.push(`user {${flags.join(' ')}} ${text.replace(/\s+/g, ' ').slice(0, 90)}`);
        } else if (o.type === 'assistant') {
          for (const b of (o.message && o.message.content) || []) {
            if (b.type === 'tool_use') log.push(`assistant tool_use ${b.name}`);
            if (b.type === 'text' && b.text.trim()) log.push(`assistant text ${b.text.replace(/\s+/g, ' ').slice(0, 60)}`);
          }
        } else if (o.type === 'system' && !/hook_|thinking_tokens|status/.test(o.subtype || '')) {
          log.push(`system/${o.subtype}`);
        } else if (o.type === 'result') {
          log.push(`result/${o.subtype}`);
          results++;
          if (results >= 2 || (results >= 1 && sent && !second)) { child.stdin.end(); }
        }
        if (!sent && trigger(o)) {
          sent = true;
          setTimeout(() => { child.stdin.write(user(second || 'MIDTURN-MARKER: also say BANANA at the end.')); log.push('>>> mid-turn message written'); }, 0);
        }
      }
    });
    child.on('exit', () => { clearTimeout(t); resolve(`=== ${name} (telemetry ${telemetry})\n  ` + log.join('\n  ')); });
    child.stdin.write(user(first));
  });
}

(async () => {
  const toolUse = (n) => (o) => o.type === 'assistant' && ((o.message && o.message.content) || []).some((b) => b.type === 'tool_use' && b.name === n);
  console.log(await run('bash', 'Run the shell command `sleep 6` with the Bash tool, then reply DONE.', toolUse('Bash')));
  console.log(await run('skill', 'Use the probe skill now.', toolUse('Skill')));

  process.exit(0);
})();
