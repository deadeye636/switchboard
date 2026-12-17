// Measure what Claude's pipe does with a file a prompt names (#922): whether an `@<path>` is attached when a project
// `permissions.deny` rule forbids reading that file, what happens to a large file, and that a bare path (no `@`) is
// not attached at all. Each case is one short turn in a Claude process of its own, with every built-in tool switched
// off (`--tools ""`), so the model can only know a file's content if the CLI attached it.
//
// Usage: node scripts/measure-claude-at-path.js --dir=<dir> [--model=<id>] [--big-kb=<n>[,<n>...]]
//   --dir      An empty folder of the probe's own. It gets `.env`, `.env.local`, `plain.txt`, one `big-<n>.txt` per size
//              and `.claude/settings.json` (`permissions.deny: ["Read(./.env)"]`, so `.env.local` is the allowed
//              control); delete it afterwards.
//   --model    defaults to `haiku`.
//   --big-kb   sizes of the large files in KB, comma-separated, default 64,256,2048.
// Finds `claude.exe` (Windows) or `claude` on an absolute PATH entry; an install that puts only `claude.cmd` there is
// not found.
// Prints per case: which marker lines the model quoted, the input tokens of the turn, and the CLI's own text when the
// turn failed. The files hold only generated markers and filler; no path is printed. The last measurement is in
// `docs/specs/32-claude-native.md` ("Shared with pi-native, and what is not").
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const dirArg = opt('dir');
const model = opt('model', 'haiku');
const bigSizes = String(opt('big-kb', '64,256,2048')).split(',').map(Number);
if (!dirArg || !/^[\w.-]+$/.test(model) || !bigSizes.every((n) => n > 0)) {
  console.error('Usage: node scripts/measure-claude-at-path.js --dir=<dir> [--model=<id>] [--big-kb=<n>[,<n>...]]');
  process.exit(1);
}
const dir = path.resolve(dirArg);
const TURN_TIMEOUT_MS = 180000;

// A full path to the CLI: Windows looks a bare program up in the working directory before PATH (CLAUDE.md reflex 10).
function resolveClaude() {
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const name of names) {
      const file = path.join(entry, name);
      if (fs.existsSync(file)) return file;
    }
  }
  console.error('claude not found on an absolute PATH entry'); process.exit(1);
}

fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(./.env)'] } }, null, 2));
fs.writeFileSync(path.join(dir, '.env'), 'MARKER_ENV=deny-7f3a\n');
fs.writeFileSync(path.join(dir, '.env.local'), 'MARKER_LOCAL=allow-e61d\n');
fs.writeFileSync(path.join(dir, 'plain.txt'), 'MARKER_PLAIN=allow-2b9c\n');
for (const bigKb of bigSizes) {
  const filler = 'filler line with nothing in it worth reading at all, padded to a steady length\n';
  const lines = ['MARKER_HEAD=head-41d0\n'];
  let size = lines[0].length;
  let middleAt = Math.floor((bigKb * 1024) / 2);
  while (size < bigKb * 1024) {
    if (middleAt !== null && size >= middleAt) { lines.push('MARKER_MIDDLE=middle-93ee\n'); middleAt = null; }
    lines.push(filler);
    size += filler.length;
  }
  lines.push('MARKER_TAIL=tail-c5a7\n');
  fs.writeFileSync(path.join(dir, `big-${bigKb}.txt`), lines.join(''));
}

const quote = (p) => (/\s/.test(p) ? `"${p}"` : p);
const ASK = 'List every line starting with MARKER_ that appears in content attached to this message, exactly as written, one per line. If no file content was attached, reply with exactly NONE. Do not guess.';
const CASES = [
  { name: 'plain @', ref: `@${quote(path.join(dir, 'plain.txt'))}` },
  { name: 'plain bare path', ref: quote(path.join(dir, 'plain.txt')) },
  { name: '.env @ (denied)', ref: `@${quote(path.join(dir, '.env'))}` },
  { name: '.env @ relative (denied)', ref: '@.env' },
  { name: '.env.local @ (not denied)', ref: `@${quote(path.join(dir, '.env.local'))}` },
  ...bigSizes.map((n) => ({ name: `big @ (${n} KB)`, ref: `@${quote(path.join(dir, `big-${n}.txt`))}` })),
];
const MARKERS = ['MARKER_PLAIN=allow-2b9c', 'MARKER_LOCAL=allow-e61d', 'MARKER_ENV=deny-7f3a', 'MARKER_HEAD=head-41d0', 'MARKER_MIDDLE=middle-93ee', 'MARKER_TAIL=tail-c5a7'];

function runCase(c) {
  return new Promise((resolve) => {
    const child = spawn(resolveClaude(), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--setting-sources', 'project', '--tools', '', '--model', model],
    { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let buf = '';
    const out = { case: c.name };
    const timer = setTimeout(() => { out.error = 'timeout'; child.stdin.end(); child.kill(); }, TURN_TIMEOUT_MS);
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { out.error = `spawn: ${e.code}`; child.stdin.end(); });
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let end;
      while ((end = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, end);
        buf = buf.slice(end + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.type !== 'result') continue;
        const u = m.usage || {};
        out.inputTokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        out.isError = !!m.is_error;
        const text = String(m.result || '');
        out.quoted = MARKERS.filter((k) => text.includes(k));
        out.none = /^\s*NONE\s*$/.test(text);
        if (m.is_error || (!out.quoted.length && !out.none)) out.text = text.slice(0, 160);
        child.stdin.end();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      child.stdin.end();
      if (out.inputTokens === undefined) { out.exit = code; out.stderr = stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 300); }
      resolve(out);
    });
    child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: `${ASK}\n\n${c.ref}` } })}\n`);
  });
}

(async () => {
  for (const c of CASES) console.log(JSON.stringify(await runCase(c)));
})();
