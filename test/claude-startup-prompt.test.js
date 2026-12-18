// #935 — an untrusted --add-dir stops terminal Claude at a question no hook reports, so the app says it waits.
//
// The backend's answer (`src/backends/claude/startup-prompt.js`) against real folders and a config keyed the way
// Claude's own trust lookup keys it (`config.js`), what that answer becomes in the attention vocabulary, and where the
// spawn path tells it (read as text: the PTY has no seam in a test).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startupPrompt } = require('../src/backends/claude/startup-prompt');
const config = require('../src/backends/claude/config');
const attentionSource = require('../src/shared/attention-source');
const backends = require('../src/backends');
const { stripComments } = require('./helpers/strip-comments');

function fixture(t, trustedDirs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-935-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mk = (name) => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
  const dirs = { project: mk('project'), trusted: mk('trusted'), under: mk(path.join('trusted', 'sub')), stranger: mk('stranger') };
  const home = mk('home');
  const projects = {};
  for (const key of trustedDirs) projects[config.cliProjectKey(dirs[key])] = { hasTrustDialogAccepted: true };
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects }));
  return { dirs, env: { CLAUDE_CONFIG_DIR: home } };
}

// The hook speaks on Windows only (measured there); the cases that expect an answer run there.
const WIN = process.platform === 'win32';

test('a trusted extra folder asks nothing; an untrusted one is the question, named', { skip: !WIN }, async (t) => {
  const { dirs, env } = fixture(t, ['project', 'trusted']);
  assert.equal(await startupPrompt({ options: { addDirs: dirs.trusted }, env, cwd: dirs.project }), null);
  const answer = await startupPrompt({ options: { addDirs: `${dirs.trusted}, ${dirs.stranger}` }, env, cwd: dirs.project });
  assert.equal(answer.promptKind, 'select');
  assert.deepEqual(answer.folders, [dirs.stranger]);
});

test('a folder under a trusted one is not asked about, as measured on Windows', { skip: !WIN }, async (t) => {
  const { dirs, env } = fixture(t, ['trusted']);
  assert.equal(await startupPrompt({ options: { addDirs: dirs.under }, env, cwd: dirs.project }), null);
});

test('off Windows nothing is reported until measured there, and a network path is never judged', async (t) => {
  const { dirs, env } = fixture(t, []);
  assert.equal(await startupPrompt({ options: { addDirs: '\\\\server\\share\\x' }, env, cwd: dirs.project }), null,
    'a UNC path would be an SMB connection on the main thread');
  assert.equal(await startupPrompt({ options: { addDirs: '//server/share/x' }, env, cwd: dirs.project }), null);
  if (!WIN) assert.equal(await startupPrompt({ options: { addDirs: dirs.stranger }, env, cwd: dirs.project }), null);
});

test('a relative extra folder is the session\'s, not this process\'s', { skip: !WIN }, async (t) => {
  const { dirs, env } = fixture(t, ['project']);
  const answer = await startupPrompt({ options: { addDirs: path.join('..', 'stranger') }, env, cwd: dirs.project });
  assert.deepEqual(answer.folders, [dirs.stranger]);
});

test('no extra folder, or no config to read, is no question', async (t) => {
  const { dirs, env } = fixture(t, []);
  assert.equal(await startupPrompt({ options: {}, env, cwd: dirs.project }), null);
  assert.equal(await startupPrompt({ options: { addDirs: dirs.stranger }, env: { CLAUDE_CONFIG_DIR: path.join(dirs.project, 'nope') }, cwd: dirs.project }), null);
});

test('the answer is a binding `waiting` edge: needs attention, and not busy', () => {
  const sig = attentionSource.classifyAttentionSignal({ source: 'bind', payload: { kind: 'waiting', prompt_kind: 'select' } });
  assert.equal(sig.kind, 'needs-attention');
  assert.equal(sig.busy, false);
  assert.match(sig.reason, /Waiting for you/);
});

test('terminal Claude and a template on it declare the hook; Claude (GUI) does not, because -p starts with the folder', () => {
  assert.equal(typeof backends.get('claude').startupPrompt, 'function');
  assert.equal(backends.get('claude-native').startupPrompt, undefined);
});

test('spawn: asked for a terminal only, with the launch\'s options, environment and folder, and told as waiting once the session exists', () => {
  const s = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'terminal', 'spawn.js'), 'utf8'));
  assert.match(s, /!backend\.transport && typeof backend\.startupPrompt === 'function'/);
  assert.match(s, /backend\.startupPrompt\(\{ options: launchOptions, env: promptEnv, cwd: projectPath \}\)/);
  assert.ok(s.indexOf('backend.startupPrompt({') > s.indexOf('Object.assign(ptyEnv, sessionResourcesEnv)'), 'asked once the environment is final');
  const set = s.indexOf('ctx.activeSessions.set(sessionId, session);');
  const told = s.indexOf("ctx.deliverBindSignal(sessionId, { kind: 'waiting'");
  assert.ok(set > 0 && told > set, 'told after the session is registered');
  assert.match(s.slice(set, told), /ctx\.activeSessions\.get\(sessionId\) !== session \|\| session\.exited/);
});
