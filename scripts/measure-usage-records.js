'use strict';
// measure-usage-records.js — which records in each CLI's store name a skill or an agent that was used (#964, spec 57, O2).
//
//   node scripts/measure-usage-records.js [days] [claude,codex,pi,agy]
//
// Read-only over the user's real stores. It prints counts and field names, never a text, a name or a path. The numbers it gave
// are in docs/backend-formats.md, "Which records say that a skill or an agent was used". A long history takes minutes: Claude's
// transcripts of 45 days were about 2 500 files.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const zlib = require('zlib');

const days = Number(process.argv[2]) || 30;
const wanted = (process.argv[3] || 'claude,codex,pi,agy').split(',');
const since = Date.now() - days * 864e5;
const SKILL_FILE = /[\\/]+([^\\/"'\s]+)[\\/]+SKILL\.md/;
const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };

function* transcripts(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* transcripts(p);
    else if (/\.jsonl(\.zst)?$/.test(e.name) && fs.statSync(p).mtimeMs >= since) yield p;
  }
}

async function records(file, fn) {
  const raw = fs.createReadStream(file);
  const input = file.endsWith('.zst') ? raw.pipe(zlib.createZstdDecompress()) : raw;
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    let r = null;
    try { r = JSON.parse(line); } catch { continue; }
    fn(r, line);
  }
}

const READERS = {
  async claude() {
    const c = {};
    for (const f of transcripts(path.join(os.homedir(), '.claude', 'projects'))) {
      bump(c, 'files');
      await records(f, (r) => {
        const content = r.message && r.message.content;
        if (r.type === 'assistant' && Array.isArray(content)) {
          for (const b of content) {
            if (b.type !== 'tool_use') continue;
            const input = b.input || {};
            if (b.name === 'Skill') bump(c, input.skill ? 'Skill call with input.skill' : 'Skill call without it');
            if (b.name === 'Agent' || b.name === 'Task') bump(c, input.subagent_type ? 'agent call with subagent_type' : 'agent call without it');
          }
        }
        if (r.type === 'user') {
          const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => b.text || '').join('\n') : '';
          if (/<command-name>/.test(text)) bump(c, 'typed command record');
          if (/^Base directory for this skill:/m.test(text)) bump(c, 'skill text injected');
        }
      });
    }
    return c;
  },
  async codex() {
    const c = {};
    for (const f of transcripts(path.join(os.homedir(), '.codex', 'sessions'))) {
      bump(c, 'files');
      await records(f, (r) => {
        const p = r.payload || {};
        const spawn = r.type === 'session_meta' && p.source && p.source.subagent && p.source.subagent.thread_spawn;
        if (spawn) bump(c, spawn.agent_role ? 'child header with agent_role' : 'child header without it');
        if (r.type !== 'response_item' || !/^(?:function|custom_tool)_call$/.test(p.type)) return;
        const args = String(p.arguments || p.input || '');
        if (p.name === 'spawn_agent') bump(c, /"agent_type"/.test(args) ? 'spawn_agent with agent_type' : 'spawn_agent without it');
        else if (SKILL_FILE.test(args)) bump(c, 'SKILL.md named in a tool call');
      });
    }
    return c;
  },
  async pi() {
    const c = {};
    for (const f of transcripts(path.join(os.homedir(), '.pi', 'agent', 'sessions'))) {
      bump(c, 'files');
      await records(f, (r) => {
        for (const b of (r.message && Array.isArray(r.message.content) ? r.message.content : [])) {
          if (b.type !== 'toolCall') continue;
          if (b.name === 'subagent') bump(c, 'subagent call');
          else if (SKILL_FILE.test(JSON.stringify(b.arguments || {}).replace(/\\\\/g, '\\'))) bump(c, `SKILL.md named in a ${b.name} call`);
        }
      });
    }
    return c;
  },
  async agy() {
    const { DatabaseSync } = require('node:sqlite');
    const root = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const c = {};
    let files = [];
    try { files = fs.readdirSync(path.join(root, 'conversations')).filter((f) => f.endsWith('.db')); } catch { return c; }
    for (const f of files) {
      const p = path.join(root, 'conversations', f);
      if (fs.statSync(p).mtimeMs < since) continue;
      bump(c, 'files');
      let db = null;
      try {
        db = new DatabaseSync(p, { readOnly: true });
        for (const r of db.prepare('SELECT step_type, step_payload FROM steps WHERE step_payload IS NOT NULL').iterate()) {
          const s = Buffer.from(r.step_payload).toString('latin1');
          if (/\bview_file\b/.test(s) && SKILL_FILE.test(s)) bump(c, `SKILL.md and view_file in a step of type ${r.step_type}`);
        }
      } catch { bump(c, 'unreadable'); } finally { if (db) db.close(); }
    }
    try {
      const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'), { readOnly: true });
      const n = db.prepare("SELECT SUM(COALESCE(parent_conversation_id,'')<>'') child, SUM(COALESCE(parent_conversation_id,'')<>'' AND COALESCE(agent_name,'')<>'') named FROM conversation_summaries").get();
      Object.assign(c, { 'child conversations': n.child, 'of them with agent_name': n.named });
      db.close();
    } catch { bump(c, 'no summaries'); }
    return c;
  },
};

(async () => {
  for (const id of wanted) if (READERS[id]) console.log(id, JSON.stringify(await READERS[id](), null, 1));
})();
