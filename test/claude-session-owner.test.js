// #927 — a Claude session of another account. The CLI stops at a dialog the app cannot see, so the app asks first.
//
// Three layers: the backend's reading of a transcript's owner and of the login (`src/backends/claude/session-owner.js`,
// against real files), where the spawn puts the chosen variable and the renderer's wiring (read as text: no seam).
// The gate that holds a resume back runs in test/spawn-guards.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const owner = require('../src/backends/claude/session-owner');
const backends = require('../src/backends');
const { stripComments } = require('./helpers/strip-comments');

const ME = { accountUuid: 'acct-me', organizationUuid: 'org-me' };
const line = (o) => JSON.stringify(o);
const ownerLine = (a, o) => line({ type: 'session-owner', accountUuid: a, organizationUuid: o, sessionId: 's' });

function fixture(t, transcriptLines, account = ME) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-927-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, transcriptLines.join('\n') + '\n');
  const configPath = path.join(dir, '.claude.json');
  fs.writeFileSync(configPath, JSON.stringify(account ? { oauthAccount: { ...account, emailAddress: 'x' } } : { projects: {} }));
  return { file, configPath };
}

test('the LAST session-owner line is the owner: a session copied to this account counts as this account\'s', async (t) => {
  const { file, configPath } = fixture(t, [
    ownerLine('acct-other', 'org-other'),
    line({ type: 'user', message: { role: 'user', content: 'hi' } }),
    ownerLine('acct-me', 'org-me'),
  ]);
  assert.deepEqual(await owner.resumeAccount.check({ file, configPath }), { foreign: false });
});

test('another account, or the same account in another organization, is foreign', async (t) => {
  const a = fixture(t, [ownerLine('acct-other', 'org-me')]);
  assert.deepEqual(await owner.resumeAccount.check(a), { foreign: true });
  const b = fixture(t, [ownerLine('acct-me', 'org-other')]);
  assert.deepEqual(await owner.resumeAccount.check(b), { foreign: true });
});

test('no owner line, no OAuth login, or an unreadable file answers null: the launch goes ahead as before', async (t) => {
  const none = fixture(t, [line({ type: 'user' })]);
  assert.equal(await owner.resumeAccount.check(none), null);
  const apiKey = fixture(t, [ownerLine('acct-other', 'org-other')], null);
  assert.equal(await owner.resumeAccount.check(apiKey), null, 'an API-key login has no account to compare');
  assert.equal(await owner.resumeAccount.check({ file: path.join(os.tmpdir(), 'sb-927-missing.jsonl'), configPath: none.configPath }), null);
});

test('a last turn longer than a read chunk is read past, and the LAST owner before it counts, not the first', async (t) => {
  const big = line({ type: 'assistant', message: { content: 'x'.repeat(700 * 1024) } });
  const a = fixture(t, [ownerLine('acct-other', 'org-me'), big]);
  assert.deepEqual(await owner.resumeAccount.check(a), { foreign: true }, 'the only owner, behind a long line');
  const b = fixture(t, [ownerLine('acct-other', 'org-other'), line({ type: 'user' }), ownerLine('acct-me', 'org-me'), big]);
  assert.deepEqual(await owner.resumeAccount.check(b), { foreign: false }, 'continued on this account: the later owner wins');
  const c = fixture(t, [ownerLine('acct-me', 'org-me'), line({ type: 'user' }), ownerLine('acct-other', 'org-other'), big]);
  assert.deepEqual(await owner.resumeAccount.check(c), { foreign: true });
});

test('an owner line that sits exactly across a chunk boundary is still read', async (t) => {
  const filler = (n) => line({ type: 'progress', pad: 'y'.repeat(n) });
  for (const shift of [-40, -1, 0, 1, 40]) {
    const tail = line({ type: 'assistant', pad: 'z'.repeat(256 * 1024 - 60 + shift) });
    const f = fixture(t, [filler(1000), ownerLine('acct-other', 'org-me'), tail]);
    assert.deepEqual(await owner.resumeAccount.check(f), { foreign: true }, `shift ${shift}`);
  }
});

test('the login is read from the Claude home the launch names (CLAUDE_CONFIG_DIR), else the app\'s', () => {
  assert.equal(owner.configPathFor({ CLAUDE_CONFIG_DIR: path.join('x', 'home') }), path.join('x', 'home', '.claude.json'));
  assert.equal(owner.configPathFor({}), require('../src/backends/claude/config').claudeConfigPath());
});

test('the launch variable is the one measured to skip the dialog in both modes, and every Claude entry carries the hook', () => {
  assert.deepEqual(owner.resumeAccount.launchEnv, { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
  assert.equal(backends.get('claude').resumeAccount, owner.resumeAccount);
  assert.equal(backends.get('claude-native').resumeAccount, owner.resumeAccount);
});

// The spawn gate itself runs in test/spawn-guards.test.js, through that file's harness.

test('the chosen launch carries the backend\'s variable, after the CLI home and before the user\'s env (source check: the PTY has no seam here)', () => {
  const s = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'terminal', 'spawn.js'), 'utf8'));
  const env = s.slice(s.indexOf('const ptyEnv = {'), s.indexOf('};', s.indexOf('const ptyEnv = {')));
  assert.ok(env.indexOf('cliHomeEnv') < env.indexOf('accountEnv'), 'after the home variable');
  assert.match(s, /accountEnv = backend\.resumeAccount\.launchEnv/);
});

test('renderer: the refusal opens the dialog; Continue retries with the answer, Fork uses the ordinary fork with its answer', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.match(app, /result\.accountMismatch[\s\S]{0,200}showAccountMismatchChoice/);
  assert.match(app, /accountChoice \? \{ accountChoice \}/);
  const dlg = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'dialogs', 'dialogs.js'), 'utf8');
  const fn = dlg.slice(dlg.indexOf('async function showAccountMismatchChoice'), dlg.indexOf('window.showAccountMismatchChoice'));
  assert.match(fn, /accountChoice: 'continue'/);
  assert.match(fn, /forkSession\(session, project, \{ accountChoice: 'fork' \}\)/, 'the dialog\'s answer rides along: no second question');
  assert.match(app, /result\.accountMismatch && launchOptions && launchOptions\.forkFrom[\s\S]{0,200}confirmForeignFork[\s\S]{0,200}accountChoice: 'fork'/, 'a plain fork asks, then retries with the answer');
});
