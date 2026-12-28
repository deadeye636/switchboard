'use strict';
// #964 (spec 57): what each CLI loads into a session's context, when, and up to which size. Every backend answers
// `contextFiles`, with an async function or null; the two that answer are pinned over fixture homes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ctxfiles-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const backends = require('../src/backends');
const codexResources = require('../src/backends/codex/resources');
const claudeFiles = require('../src/backends/claude/context-files');
const codexFiles = require('../src/backends/codex/context-files');

let n = 0;
/** A fresh home and project, filled from `{ 'home/…' or 'project/…': text }`. */
function fixture(files) {
  const dir = path.join(root, String(++n));
  for (const d of ['home', 'project', 'store', 'user']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  return { home: path.join(dir, 'home'), project: path.join(dir, 'project'), store: path.join(dir, 'store'), user: path.join(dir, 'user') };
}
function claudeHook(f, specs = []) {
  return claudeFiles.createContextFiles({
    top: root, claudeHome: () => f.home, storeDirOf: (p) => { f.storeAskedFor = p; return f.store; }, modelSpecs: (model, configured) => [model, ...specs, ...configured].filter(Boolean),
    settingsFiles: (p) => [path.join(p, '.claude', 'settings.local.json'), path.join(p, '.claude', 'settings.json'), path.join(f.home, 'settings.json')],
    listPlugins: (q) => { f.pluginsAskedFor = q.projectPath; return { plugins: f.plugins || [] }; },
  });
}
function codexHook(f, extra = {}) {
  return codexFiles.createContextFiles({
    isTrusted: () => true, ...extra,
    codexHome: () => f.home, userHome: () => f.user,
    listResources: codexResources.createListResources({ codexHome: () => f.home }), expandResource: codexResources.expandResource,
  });
}
const loaded = (r) => r.files.map((x) => [x.name, x.load]);
const byName = (r, name) => r.files.find((x) => x.name === name);

const ANSWERS = { claude: true, 'claude-native': true, codex: true, 'codex-native': true, pi: false, 'pi-native': false, hermes: false, agy: false };
test('every backend answers contextFiles or declines with null, pinned per backend, and a template follows its base', () => {
  const ready = backends.list().filter((b) => b.status === 'ready' && !b.isProfile);
  assert.deepEqual(Object.fromEntries(ready.map((b) => [b.id, typeof b.contextFiles === 'function'])), ANSWERS);
  for (const b of ready) {
    if (!ANSWERS[b.id]) assert.equal(b.contextFiles, null, `${b.id} declines with null`);
    const template = backends.profileToDescriptor({ id: `tpl-${b.id}`, name: 'A template', backendId: b.id });
    assert.equal(template.contextFiles, b.contextFiles, `a template on ${b.id}`);
  }
});

test('Claude: a rule without paths loads at the start, one with paths on demand, its frontmatter not counted', async () => {
  const f = fixture({
    'home/CLAUDE.md': 'global', 'home/rules/a.md': 'always here',
    'project/CLAUDE.md': 'project', 'project/.claude/rules/deep/b.md': '---\npaths:\n  - "src/**"\n---\nonly there',
    'project/src/CLAUDE.md': 'nested', 'project/node_modules/x/CLAUDE.md': 'a dependency', 'project/.claude/worktrees/w/CLAUDE.md': 'a copy',
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  const rows = r.files.map((x) => [x.name, x.scope, x.load, x.always, x.onDemand]);
  assert.deepEqual(rows, [
    ['~/.claude/CLAUDE.md', 'global', 'always', 6, 0], ['~/.claude/rules/a.md', 'global', 'always', 11, 0],
    ['CLAUDE.md', 'project', 'always', 7, 0], ['.claude/rules/deep/b.md', 'project', 'on-demand', 0, 10], ['src/CLAUDE.md', 'project', 'on-demand', 0, 6],
  ]);
});

test('Claude: the limit of a file that loads on demand follows the window of the configured model', async () => {
  const rule = (chars) => ({ 'project/.claude/rules/big.md': '---\npaths: "src/**"\n---\n' + 'x'.repeat(chars) });
  const level = async (chars, specs, model) => {
    const f = fixture(rule(chars));
    const flags = byName(await claudeHook(f, specs)({ projectPath: f.project, model }), '.claude/rules/big.md').flags;
    return flags.map((x) => x.level).join();
  };
  assert.equal(await level(40000, ['claude-haiku-4-5']), '', 'at the 200K limit');
  assert.equal(await level(40001, ['claude-haiku-4-5']), 'limit', 'over the 200K limit');
  assert.equal(await level(150000, ['claude-opus-5']), '', 'at the 1M limit');
  assert.equal(await level(150001, ['claude-opus-5']), 'limit', 'over the 1M limit');
  assert.equal(await level(160000, ['claude-opus-4-6[1m]']), '', 'the 4.6 models have a larger one at 1M');
  assert.equal(await level(50000, []), 'depends', 'no model named: over it with 200K only');
  assert.equal(await level(150001, []), 'limit', 'no model named: over every limit but the 4.6 one');
  assert.equal(await level(50000, ['claude-opus-5'], 'claude-haiku-4-5'), 'limit', 'the launch option comes before the settings files');
});

test('Claude: imports load with their file, a missing one is reported, code and names are not imports', async () => {
  const f = fixture({
    'project/CLAUDE.md': 'See @docs/a.md and @gone/b.md.\nAsk @someone or mail a@example.com.\n`@docs/code.md`\n```\n@docs/fence.md\n```\n',
    'project/docs/a.md': 'Loads @c.md too', 'project/docs/c.md': 'last',
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.deepEqual(r.files.map((x) => [x.name, x.kind, x.load]), [['CLAUDE.md', 'instructions', 'always'], ['docs/a.md', 'import', 'always'], ['docs/c.md', 'import', 'always']]);
  assert.deepEqual(r.broken.map((x) => [path.basename(x.path), x.line, x.target]), [['CLAUDE.md', 1, 'gone/b.md']]);
});

test('Claude: an import loop ends', async () => {
  const f = fixture({ 'project/CLAUDE.md': '@a.md', 'project/a.md': '@CLAUDE.md @a.md' });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.equal(r.files.length, 2);
  assert.deepEqual(r.broken, []);
});

test('Claude: block comments do not count, a comment inside code does', () => {
  assert.equal(claudeFiles._withoutComments('a\n<!-- one\ntwo -->\nb\n```\n<!-- kept -->\n```'), 'a\nb\n```\n<!-- kept -->\n```');
});

test('Claude: of a skill only name and description load at the start, cut at the listing limit', async () => {
  const skill = (extra, body = 'body') => `---\nname: x\n${extra}\n---\n${body}`;
  const f = fixture({
    'project/.claude/skills/short/SKILL.md': skill('description: Does it.'),
    'project/.claude/skills/long/SKILL.md': skill('description: ' + 'd'.repeat(1000) + '\nwhen_to_use: ' + 'w'.repeat(1000)),
    'project/.claude/skills/typed/SKILL.md': skill('description: Only typed.\ndisable-model-invocation: true'),
    'project/.claude/agents/helper.md': '---\nname: helper\ndescription: Helps.\n---\nprompt',
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.deepEqual([byName(r, 'short').always, byName(r, 'short').onDemand, byName(r, 'short').load], [5 + 8, 4, 'listing']);
  assert.equal(byName(r, 'long').always, 4 + 1536);
  assert.deepEqual(byName(r, 'long').flags.map((x) => x.level), ['limit']);
  assert.equal(byName(r, 'typed').always, 0);
  assert.deepEqual([byName(r, 'helper').kind, byName(r, 'helper').always], ['agent', 6 + 6]);
});

test('Claude: the memory index counts up to its limit', async () => {
  const f = fixture({ 'store/memory/MEMORY.md': 'line\n'.repeat(300) });
  const row = byName(await claudeHook(f)({ projectPath: f.project }), 'memory/MEMORY.md');
  assert.equal(row.always, 200 * 5 - 1);
  assert.deepEqual(row.flags.map((x) => x.level), ['limit']);
});

test('Codex: one file per folder from the repository root down, an override first, the user\'s own beside them', async () => {
  const f = fixture({
    'home/AGENTS.md': 'global', 'project/.git/HEAD': '', 'project/AGENTS.md': 'root', 'project/app/AGENTS.md': 'not read', 'project/app/AGENTS.override.md': 'override',
  });
  const r = await codexHook(f)({ projectPath: path.join(f.project, 'app') });
  assert.deepEqual(r.files.map((x) => [x.name, x.scope, x.always]), [['~/.codex/AGENTS.md', 'global', 6], ['../AGENTS.md', 'project', 4], ['AGENTS.override.md', 'project', 8]]);
});

test('Codex: the limit is for the whole chain and comes from config.toml', async () => {
  const files = { 'project/.git/HEAD': '', 'project/AGENTS.md': 'x'.repeat(20000), 'project/app/AGENTS.md': 'y'.repeat(20000) };
  const measure = async (extra) => {
    const f = fixture({ ...files, ...extra });
    return (await codexHook(f)({ projectPath: path.join(f.project, 'app') })).files.map((x) => [x.always, x.flags.map((y) => y.level).join()]);
  };
  assert.deepEqual(await measure({}), [[20000, ''], [32768 - 20000, 'limit']]);
  assert.deepEqual(await measure({ 'home/config.toml': 'project_doc_max_bytes = 65536\n' }), [[20000, ''], [20000, '']]);
  assert.deepEqual(await measure({ 'home/config.toml': 'not toml = = =' }), [[20000, ''], [32768 - 20000, 'limit']], 'an unreadable config means the default');
});

test('Codex: a skill counts its name and place, the description only where the user turned it on; shared skill folders are read', async () => {
  const text = '---\nname: s\ndescription: Twelve chars\n---\nbody';
  const files = { 'home/skills/s/SKILL.md': text, 'user/.agents/skills/u/SKILL.md': text, 'project/.agents/skills/build/SKILL.md': text };
  const f = fixture(files);
  const r = await codexHook(f)({ projectPath: f.project });
  assert.deepEqual(r.files.map((x) => [x.name, x.scope]), [['s', 'global'], ['u', 'global'], ['build', 'project']]);
  const g = fixture({ ...files, 'home/config.toml': '[features]\nomit_skill_descriptions = false\n' });
  const s = byName(await codexHook(g)({ projectPath: g.project }), 's');
  assert.equal(s.always, 1 + s.path.length + 'Twelve chars'.length);
  assert.equal(byName(r, 's').always, 1 + byName(r, 's').path.length);
});

test('Claude: AGENTS.md is read only where no CLAUDE file counts, in the project or above it', async () => {
  const measure = async (files, sub = '') => { const f = fixture(files); return loaded(await claudeHook(f)({ projectPath: path.join(f.project, sub) })); };
  assert.deepEqual(await measure({ 'project/AGENTS.md': 'a' }), [['AGENTS.md', 'always']]);
  assert.deepEqual(await measure({ 'project/AGENTS.md': 'a', 'project/CLAUDE.local.md': 'l' }), [['CLAUDE.local.md', 'always']]);
  assert.deepEqual(await measure({ 'project/AGENTS.md': 'a', 'project/CLAUDE.md': '' }), [['AGENTS.md', 'always']], 'an empty one does not count');
  assert.deepEqual(await measure({ 'project/CLAUDE.md': 'c', 'project/app/AGENTS.md': 'a' }, 'app'), [['../CLAUDE.md', 'always']]);
  assert.deepEqual(await measure({ 'project/AGENTS.md': 'a', 'project/app/x.md': '' }, 'app'), [['../AGENTS.md', 'always']]);
  assert.deepEqual(await measure({ 'project/CLAUDE.md': 'c', 'project/.claude/CLAUDE.md': 'd', 'project/AGENTS.md': 'a' }), [['CLAUDE.md', 'always'], ['.claude/CLAUDE.md', 'always']]);
});

test('Claude: the user can choose which instruction files are read', async () => {
  const measure = async (value) => {
    const f = fixture({
      'project/CLAUDE.md': 'c', 'project/AGENTS.md': 'a', 'home/CLAUDE.md': 'g',
      'home/settings.json': JSON.stringify({ pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: value } } } }),
    });
    return loaded(await claudeHook(f)({ projectPath: f.project })).map((x) => x[0]);
  };
  assert.deepEqual(await measure('claude-md-and-agents-md'), ['~/.claude/CLAUDE.md', 'CLAUDE.md', 'AGENTS.md']);
  assert.deepEqual(await measure('claude-md'), ['~/.claude/CLAUDE.md', 'CLAUDE.md']);
});

test('Claude: a comment ends where it says so, and does not take the rest of the file with it', async () => {
  assert.equal(claudeFiles._withoutComments('<!-- owner --> Rules\nmore'), 'Rules\nmore');
  const f = fixture({ 'project/.claude/rules/r.md': '---\npaths: "x/**"\n---\n<!-- owner: web --> Rules\n' + 'x'.repeat(50000) });
  const row = byName(await claudeHook(f, ['claude-haiku-4-5'])({ projectPath: f.project }), '.claude/rules/r.md');
  assert.deepEqual([row.onDemand, row.flags.map((x) => x.level).join()], [50006, 'limit']);
});

test('Claude: what a subfolder holds loads on demand: its instruction files, rules and skills', async () => {
  const f = fixture({
    'project/web/AGENTS.md': 'a', 'project/api/AGENTS.md': 'a', 'project/api/CLAUDE.md': 'c',
    'project/web/.claude/rules/r.md': 'rule', 'project/web/.claude/skills/deploy/SKILL.md': '---\ndescription: d\n---\nbody',
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.deepEqual(loaded(r).sort(), [['api/CLAUDE.md', 'on-demand'], ['web/.claude/rules/r.md', 'on-demand'], ['web/AGENTS.md', 'on-demand'], ['web:deploy', 'on-demand']]);
  assert.equal(byName(r, 'web:deploy').always, 0);
});

test('Claude: skills, agents and commands of the folders above count up to the repository root, agents in subfolders and of plugins too', async () => {
  const f = fixture({
    'project/.git/HEAD': '', 'project/.claude/skills/up/SKILL.md': 'First line.\nbody', 'project/app/.claude/agents/review/deep.md': '---\ndescription: d\n---\n',
    'plugin/agents/p.md': '---\ndescription: d\n---\n', 'off/agents/q.md': 'x',
  });
  const dir = path.dirname(f.project);
  f.plugins = [{ name: 'plug', path: path.join(dir, 'plugin'), state: 'enabled', scope: 'global' }, { name: 'no', path: path.join(dir, 'off'), state: 'disabled', scope: 'global' }];
  const r = await claudeHook(f)({ projectPath: path.join(f.project, 'app') });
  assert.deepEqual(loaded(r).map((x) => x[0]).sort(), ['deep', 'plug:p', 'up']);
  assert.equal(byName(r, 'up').always, 'up'.length + 'First line.'.length, 'without a description the first line stands in');
});

test('Claude: a skill the settings hide or shorten counts what is left', async () => {
  const skill = '---\ndescription: Does it.\n---\n';
  const f = fixture({
    'project/.claude/skills/a/SKILL.md': skill, 'project/.claude/skills/b/SKILL.md': skill, 'project/.claude/skills/c/SKILL.md': skill,
    'home/settings.json': '{"skillOverrides":{"a":"off","b":"off"}}', 'project/.claude/settings.json': '{"skillOverrides":{"b":"name-only"}}',
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.deepEqual(['a', 'b', 'c'].map((n) => byName(r, n).always), [0, 1, 9]);
});

test('Claude: the memory folder is the repository\'s, can be moved and can be off', async () => {
  const f = fixture({ 'project/.git': 'gitdir: ' + path.join(root, 'main', '.git', 'worktrees', 'w'), 'project/app/x': '', 'store/memory/MEMORY.md': 'm' });
  assert.ok(byName(await claudeHook(f)({ projectPath: path.join(f.project, 'app') }), 'memory/MEMORY.md'));
  assert.equal(f.storeAskedFor, path.join(root, 'main'), 'a worktree and a subfolder ask for the main checkout\'s folder');
  const g = fixture({ 'store/memory/MEMORY.md': 'm', 'home/settings.json': '{"autoMemoryEnabled":false}' });
  assert.equal(byName(await claudeHook(g)({ projectPath: g.project }), 'memory/MEMORY.md'), undefined);
  const h = fixture({ 'project/mem/MEMORY.md': 'moved', 'project/.claude/settings.json': '{"autoMemoryDirectory":"mem"}' });
  assert.equal(byName(await claudeHook(h)({ projectPath: h.project }), 'memory/MEMORY.md').always, 5);
});

test('Claude: the memory index also stops at 25 KB, imports at four hops, and long files are named', async () => {
  const f = fixture({
    'store/memory/MEMORY.md': ('x'.repeat(999) + '\n').repeat(30), 'project/CLAUDE.md': 'a\n'.repeat(201) + '@h1.md',
    ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`project/h${i}.md`, `@h${i + 1}.md`])), 'project/.claude/skills/s/SKILL.md': 'a\n'.repeat(501),
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.equal(byName(r, 'memory/MEMORY.md').always, 25 * 1024);
  assert.ok(byName(r, 'h4.md') && !byName(r, 'h5.md'));
  assert.deepEqual([byName(r, 'CLAUDE.md'), byName(r, 's')].map((x) => x.flags.map((y) => y.level).join()), ['advice', 'advice']);
  const big = fixture({ 'project/CLAUDE.md': 'x'.repeat(40001) });
  const level = async (spec) => (await claudeHook(big, [spec])({ projectPath: big.project })).files[0].flags.length;
  assert.deepEqual([await level('claude-haiku-4-5'), await level('claude-opus-5')], [1, 0], 'the CLI warns with a 200K window');
});

test('Codex: fallback names come last, an empty override is passed over, a skill can be switched off', async () => {
  const f = fixture({
    'home/config.toml': 'project_doc_fallback_filenames = ["TEAM.md"]\n[[skills.config]]\nname = "s"\nenabled = false\n', 'project/.git/HEAD': '',
    'project/TEAM.md': 'team', 'project/app/AGENTS.override.md': ' \n', 'project/app/AGENTS.md': 'app', 'home/skills/s/SKILL.md': '---\nname: s\n---\n',
  });
  const r = await codexHook(f)({ projectPath: path.join(f.project, 'app') });
  assert.deepEqual(r.files.map((x) => [x.name, x.always]), [['../TEAM.md', 4], ['AGENTS.md', 3], ['s', 0]]);
});

/** Run `fn` with every fs call of the reader recorded; answers the paths touched. */
async function touched(fn) {
  const real = fs.promises;
  const paths = [];
  const names = ['stat', 'lstat', 'readFile', 'readlink', 'readdir', 'realpath'];
  const kept = Object.fromEntries(names.map((k) => [k, real[k]]));
  // Reading a link (`lstat`, `readlink`) does not follow it, so those two count only when the path itself is on the share.
  const follows = (k, p) => !['lstat', 'readlink'].includes(k) || /srv/.test(p);
  for (const k of names) real[k] = (p, ...rest) => { if (follows(k, String(p))) paths.push(String(p)); return /srv/.test(p) ? Promise.reject(new Error('no')) : kept[k].call(real, p, ...rest); };
  try { return { answer: await fn(), paths }; } finally { Object.assign(real, kept); }
}

// Only Windows opens a share for `//host/…`; elsewhere it is an ordinary local path, and touching it reaches no host.
const WINDOWS_ONLY = { skip: process.platform !== 'win32' && 'only Windows reads //host as a network share' };

test('a network path a project\'s text names is never touched, and it is not reported as missing', WINDOWS_ONLY, async () => {
  const f = fixture({ 'project/CLAUDE.md': '@//srv.invalid/share/x.md\n@\\\\srv.invalid\\s\\y.md\n@docs/here.md', 'project/docs/here.md': 'x' });
  const { answer, paths } = await touched(() => claudeHook(f)({ projectPath: f.project }));
  assert.deepEqual(paths.filter((p) => p.includes('srv')), []);
  assert.deepEqual(answer.broken, []);
  assert.ok(byName(answer, 'docs/here.md'), 'the recording did not switch the reader off');
  assert.ok(answer.notes.some((n) => /network share/.test(n)));
});

test('a link that leads to a network path is read, not followed', WINDOWS_ONLY, async () => {
  const { createReader } = require('../src/backends/context-files');
  const f = fixture({ 'project/x': '' });
  const link = path.join(f.project, 'rules');
  const lstat = fs.promises.lstat;
  const readlink = fs.promises.readlink;
  fs.promises.lstat = (p) => (p === link ? Promise.resolve({ isSymbolicLink: () => true }) : lstat(p));
  fs.promises.readlink = (p) => (p === link ? Promise.resolve('\\\\srv\\share') : readlink(p));
  try {
    const reader = createReader([f.project]);
    const { answer, paths } = await touched(() => Promise.all([reader.read(path.join(link, 'a.md')), reader.walk(link, () => true)]));
    assert.equal(answer[0].skipped, 'network');
    assert.deepEqual(answer[1].files, []);
    assert.deepEqual(paths.filter((p) => p.startsWith(link + path.sep) || p.includes('srv')), []);
  } finally { fs.promises.lstat = lstat; fs.promises.readlink = readlink; }
});

test('a file that is too large or not text is left out and said so', async () => {
  const f = fixture({ 'project/CLAUDE.md': '@big.md @bin.md', 'project/big.md': 'x'.repeat(4 * 1024 * 1024 + 1), 'project/bin.md': 'a\0b' });
  const r = await claudeHook(f)({ projectPath: f.project });
  assert.deepEqual(r.broken, []);
  assert.deepEqual(r.notes.filter((n) => /left out/.test(n)).length, 2);
});

test('a walk stops at its bounds and says so, and does not run in circles', async () => {
  const { createReader } = require('../src/backends/context-files');
  const f = fixture({ 'project/a/1.md': '', 'project/b/2.md': '', 'project/node_modules/3.md': '' });
  const reader = createReader([f.project]);
  assert.deepEqual([(await reader.walk(f.project, () => true, { maxDirs: 2 })).truncated, (await reader.walk(f.project, () => true, { maxFiles: 1 })).truncated], [true, true]);
  try { fs.symlinkSync(f.project, path.join(f.project, 'a', 'loop'), 'junction'); } catch { return; }
  assert.equal((await reader.walk(f.project, () => true, { followLinks: true })).files.length, 2);
});

test('Codex: an isolated run does not read the user\'s real shared skills', async () => {
  const f = fixture({ 'iso/sessions/x': '', 'iso/.agents/x': '' });
  const base = path.dirname(f.project);
  const kept = process.env.SWITCHBOARD_STORE_CODEX;
  process.env.SWITCHBOARD_STORE_CODEX = path.join(base, 'iso', '.codex', 'sessions');
  try {
    const { paths } = await touched(() => backends.get('codex').contextFiles({ projectPath: f.project }));
    const real = path.join(os.homedir(), '.agents');
    assert.deepEqual(paths.filter((p) => p === real || p.startsWith(real + path.sep)), []);
    assert.ok(paths.some((p) => p.startsWith(path.join(base, 'iso'))));
  } finally { if (kept === undefined) delete process.env.SWITCHBOARD_STORE_CODEX; else process.env.SWITCHBOARD_STORE_CODEX = kept; }
});

/** `fn` with links that are only pretended: `{ [path]: target }`. Real ones need a privilege on Windows. */
async function withLinks(links, fn) {
  const { lstat, readlink } = fs.promises;
  fs.promises.lstat = (p) => (p in links ? Promise.resolve({ isSymbolicLink: () => true }) : lstat(p));
  fs.promises.readlink = (p) => (p in links ? Promise.resolve(links[p]) : readlink(p));
  try { return await touched(fn); } finally { fs.promises.lstat = lstat; fs.promises.readlink = readlink; }
}
const SHARE = process.platform === 'win32' ? '\\\\srv\\share' : null; // a UNC path is one on Windows only

test('no link leads to a share: in the middle, relative to another link, .git, settings, a walk\'s root or entry', { skip: !SHARE }, async () => {
  const { createReader } = require('../src/backends/context-files');
  const f = fixture({ 'project/sub/deep/x': '', 'project/CLAUDE.md': 'c', 'project/.claude/settings.json': '{}' });
  const at = (...p) => path.join(f.project, ...p);
  const chained = { [at('a')]: path.join('sub', 'deep'), [at('sub', 'deep', 'b')]: path.join('..', 'net'), [at('sub', 'net')]: SHARE };
  for (const p of [at('a', 'b', 'x.md'), at('sub', 'deep', 'b', 'x.md'), at('sub', 'net')]) {
    const r = await withLinks(chained, async () => { const reader = createReader([f.project]); return [await reader.read(p), await reader.exists(p), await reader.walk(p, () => true)]; });
    assert.deepEqual([r.answer[0].skipped, r.answer[1], r.answer[2].files], ['network', true, []], p);
    assert.deepEqual(r.paths.filter((x) => x === p || x.includes('srv')), [], p);
  }
  for (const rel of [['.git'], ['.claude', 'settings.json'], ['.claude', 'skills'], ['.claude', 'rules'], ['CLAUDE.md']]) {
    const r = await withLinks({ [at(...rel)]: SHARE }, () => claudeHook(f)({ projectPath: f.project }));
    assert.deepEqual(r.paths.filter((x) => x === at(...rel) || x.startsWith(at(...rel) + path.sep) || x.includes('srv')), [], rel.join('/'));
    assert.equal(f.pluginsAskedFor, rel[1] === 'settings.json' ? null : f.project, 'the plugin list reads the settings itself');
  }
  const readdir = fs.promises.readdir;
  fs.promises.readdir = async (p, o) => (p === at('sub') ? [{ name: 'net', isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true }] : readdir(p, o));
  try {
    const r = await withLinks(chained, () => createReader([f.project]).walk(at('sub'), () => true, { followLinks: true }));
    assert.deepEqual([r.answer.files, r.paths.filter((x) => x === at('sub', 'net') || x.includes('srv'))], [[], []]);
  } finally { fs.promises.readdir = readdir; }
});

test('links in a circle end, and an archive is not touched', async () => {
  const { createReader } = require('../src/backends/context-files');
  const f = fixture({ 'project/x': '' });
  const at = (n) => path.join(f.project, n);
  const r = await withLinks({ [at('a')]: 'b', [at('b')]: 'a' }, () => createReader([f.project]).read(at('a')));
  assert.equal(r.answer.skipped, 'network');
  const asar = await touched(() => createReader([f.project]).exists(path.join(f.project, 'app.asar', 'x.md')));
  assert.deepEqual([asar.answer, asar.paths.filter((p) => p.includes('.asar'))], [true, []]);
});

test('Claude: a skill inside a skill, a hidden folder and a worktree copy are not listed, one called build is', async () => {
  const f = fixture({
    'home/skills/build/SKILL.md': 'b', 'home/skills/one/SKILL.md': 'o', 'home/skills/one/template/SKILL.md': 't', 'home/skills/.trash/old/SKILL.md': 'x',
    'project/.worktrees/w/CLAUDE.md': 'copy', 'project/.claude-worktrees/w/CLAUDE.md': 'copy',
  });
  assert.deepEqual(loaded(await claudeHook(f)({ projectPath: f.project })), [['build', 'listing'], ['one', 'listing']]);
});

test('Claude: a package name and an import in a comment are not reported as missing, a file that is too large still counts as there', async () => {
  const f = fixture({ 'project/CLAUDE.md': 'Uses @types/node.js\n<!-- old: @docs/gone.md -->\n@docs/none.json', 'project/docs/x': '' });
  assert.deepEqual((await claudeHook(f)({ projectPath: f.project })).broken.map((b) => [b.target, b.line]), [['docs/none.json', 3]]);
  const g = fixture({ 'project/CLAUDE.md': 'x'.repeat(4 * 1024 * 1024 + 1), 'project/AGENTS.md': 'a' });
  const big = await claudeHook(g)({ projectPath: g.project });
  assert.deepEqual([loaded(big), big.notes.filter((n) => /left out/.test(n))], [[], ['One file was left out: over 4 MB.']]);
});

const hooksOf = (...commands) => JSON.stringify({
  permissions: { allow: commands.map((c) => `Bash(${c.command || c})`) },
  hooks: { Stop: [{ hooks: commands.map((c) => (typeof c === 'string' ? { type: 'command', command: c } : { type: 'command', ...c })) }] },
}, null, 1);
const deadHooks = (r) => r.broken.filter((b) => b.kind === 'hook').map((b) => b.target);

test('Claude: a hook whose script is gone is reported with file and line, one that is there is not', async () => {
  const f = fixture({
    'project/tools/here.sh': '', 'project/tools/a b.sh': '',
    'project/.claude/settings.json': hooksOf('bash "$CLAUDE_PROJECT_DIR"/tools/here.sh', 'bash "$CLAUDE_PROJECT_DIR"/tools/gone.sh', '"${CLAUDE_PROJECT_DIR}/tools/a b.sh"', 'node ./tools/gone.js --fix',
      { command: 'node', args: ['${CLAUDE_PROJECT_DIR}/tools/gone too.mjs', '--x'] }, { command: '${CLAUDE_PROJECT_DIR}/tools/here.sh', args: [] }),
    'home/settings.json': hooksOf('sh ~/no-such-folder-964/x.sh', 'node tools/relative.js', { type: 'http', url: 'http://127.0.0.1/x.js' }),
  });
  const r = await claudeHook(f)({ projectPath: f.project });
  const gone = '$CLAUDE_PROJECT_DIR/tools/gone.sh';
  assert.deepEqual(deadHooks(r), [gone, './tools/gone.js', '${CLAUDE_PROJECT_DIR}/tools/gone too.mjs', '~/no-such-folder-964/x.sh']);
  const text = fs.readFileSync(path.join(f.project, '.claude', 'settings.json'), 'utf8').split('\n');
  const at = (t) => r.broken.find((b) => b.target === t);
  // The line of the hook, not of the permission that names the same script further up, and also for a quoted path.
  assert.match(text[at(gone).line - 1], /"command": .*gone\.sh/);
  assert.match(text[at('./tools/gone.js').line - 1], /"command": .*gone\.js/);
  assert.match(text[at('${CLAUDE_PROJECT_DIR}/tools/gone too.mjs').line - 1], /^\s+"\$\{CLAUDE.*gone too/);
  assert.deepEqual([at(gone).name, at(gone).scope, at('~/no-such-folder-964/x.sh').scope], ['.claude/settings.json', 'project', 'global']);
});

test('Claude: hooks that are switched off are not looked at', async () => {
  const f = fixture({ 'project/.claude/settings.json': hooksOf('sh ./tools/gone.sh'), 'home/settings.json': '{"disableAllHooks":true}' });
  assert.deepEqual(deadHooks(await claudeHook(f)({ projectPath: f.project })), []);
});

test('only the script a command surely starts is looked at', async () => {
  const { createReader, deadHooks: dead } = require('../src/backends/context-files');
  const f = fixture({ 'project/x': '' });
  const missing = async (command, extra = {}) => (await dead(createReader([f.project]), '', [command], { folder: f.project, vars: { MINE: f.project, REPO_ROOT: f.project }, ...extra })).rows.map((r) => r.target);
  for (const quiet of [
    '[ -f ./a/x.sh ] && ./a/x.sh', 'test -x ./a/x.sh && ./a/x.sh', 'if exist a\\x.cmd a\\x.cmd', 'command -v ./a/x.sh && ./a/x.sh', 'ls ./a/x.sh 2>/dev/null && ./a/x.sh', '[ "$X" = 1 -a -f ./a/x.sh ] && ./a/x.sh',
    'cd sub && ./a/x.sh', 'env -C sub ./a/x.sh', 'x.sh', 'node x.js', 'npx eslint.js', '$UNKNOWN/a/x.sh', '%UNKNOWN%\\a\\x.cmd', './a/*.js', 'echo hi > ./a/x.js', 'curl -o ./a/x.sh https://example.com/a/x.sh',
    'npx eslint --config=./a/eslint.config.js', 'node --experimental-loader a/hooks.mjs ./a/y.js', 'node --require=./a/x.js ./a/y.js', 'node -r ./a/x.js ./a/y.js', 'node -e "./a/x.js"', 'bash -c "node ./a/x.js"', 'python -m a/x.py', 'touch ./tmp/x.py', 'cp x a/x.sh && ./a/x.sh',
    'grep -v dist/bundle.js', 'git diff main -- src/gone.js', 'npx vercel/next.js', 'ssh host ~/bin/x.sh', 'true # ./old/x.sh', 'A=./a/x.sh', '# ./old/x.sh', 'npm run build && node ./dist/x.js',
    ['pwsh', '-Command', './a/x.ps1'], ['pwsh', '-File'], ['bash', '-c', 'cd sub; "$1"', '--', './a/y.sh'], [], '', '   ', '"' + 'a/'.repeat(3000) + 'x.sh"',
  ]) assert.deepEqual(await missing(quiet), [], JSON.stringify(quiet).slice(0, 80));
  for (const [command, target] of [
    ['MINE=1 OTHER="a b" node "$MINE/a/x.js"; ./b/y.sh', '$MINE/a/x.js'], ['HOOK=./a/x.sh bash -e ./b/y.sh|cat', './b/y.sh'], ['./a/x.sh', './a/x.sh'], ['node --no-warnings ./a/x.js 2>/dev/null || true', './a/x.js'],
    [['pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', './a/x.ps1', '-Y'], './a/x.ps1'], ['cmd /d /c a\\x.cmd', 'a\\x.cmd'], ['& "$env:MINE/a/x.ps1"', '$env:MINE/a/x.ps1'], ['/bin/sh ./a/x.sh', './a/x.sh'],
    ['python3 -u "$(git rev-parse --show-toplevel)/a/x.py"', '$(git rev-parse --show-toplevel)/a/x.py'], [['node', '${MINE}/a b/x.js'], '${MINE}/a b/x.js'],
  ]) assert.deepEqual(await missing(command), [target], JSON.stringify(command));
  assert.deepEqual(await missing('./a/x.sh', { folder: null }), [], 'without a folder a relative path is no claim');
  if (process.platform === 'win32') {
    const bash = '/' + f.project[0].toLowerCase() + f.project.slice(2).replace(/\\/g, '/');
    assert.deepEqual(await missing(`sh ${bash}/gone/x.sh`), [bash + '/gone/x.sh']);
    assert.deepEqual(await missing('/usr/local/x.sh'), []);
    assert.deepEqual(await missing('sh //srv.invalid/s/x.sh'), []);
  }
});

test('a settings file full of hooks is cut at a fixed number and said so', async () => {
  const f = fixture({ 'project/.claude/settings.json': hooksOf(...Array.from({ length: 8000 }, (_, i) => `sh ./gone/${i}.sh`)) });
  const { answer: r, paths } = await touched(() => claudeHook(f)({ projectPath: f.project }));
  assert.equal(new Set(paths.filter((q) => /gone.\d+\.sh$/.test(q))).size, 200, 'the rest was not looked for either');
  assert.equal(deadHooks(r).length, 200);
  assert.ok(r.notes.includes('.claude/settings.json holds more hooks than are looked at.'));
});

test('Codex: hooks of hooks.json and config.toml, the Windows command on Windows, none when the feature is off or the project is not trusted', async () => {
  const both = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'sh "$(git rev-parse --show-toplevel)/a/unix.sh"', commandWindows: 'pwsh -File ./a/win.ps1' }] }] } }, null, 1);
  const files = {
    'project/.git/x': '', 'project/.codex/hooks.json': both,
    'home/config.toml': '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = \'node "~/no-such-folder-964/y.js"\'\n',
  };
  const f = fixture(files);
  const r = await codexHook(f)({ projectPath: f.project });
  assert.deepEqual(r.broken.map((b) => [b.name, b.scope, b.target, b.line]), [
    ['~/.codex/config.toml', 'global', '~/no-such-folder-964/y.js', 4],
    ['.codex/hooks.json', 'project', ...(process.platform === 'win32' ? ['./a/win.ps1', 9] : ['$(git rev-parse --show-toplevel)/a/unix.sh', 8])],
  ]);
  const off = fixture({ ...files, 'home/config.toml': '[features]\nhooks = false\n' });
  assert.deepEqual((await codexHook(off)({ projectPath: off.project })).broken, []);
  const stranger = await codexHook(f, { isTrusted: () => false })({ projectPath: f.project });
  assert.deepEqual(stranger.broken.map((b) => b.scope), ['global']);
  assert.ok(stranger.notes.some((n) => /only once the project is trusted/.test(n)));
});

test('the line is that of the hook: past a folder called hooks further up, and past a longer command that holds the same text', async () => {
  const text = JSON.stringify({
    env: { X: '.claude/hooks' }, permissions: { allow: ['Bash(./.claude/hooks/other.sh)', 'Bash(./.claude/hooks/gone.sh)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'cd sub && ./.claude/hooks/gone.sh' }, { type: 'command', command: './.claude/hooks/gone.sh' }] }] },
  }, null, 1);
  const f = fixture({ 'project/.claude/settings.json': text });
  const r = await claudeHook(f)({ projectPath: f.project });
  const wanted = text.split('\n').findIndex((l) => l.includes('"command": "./.claude/hooks/gone.sh"')) + 1;
  assert.deepEqual(r.broken.map((b) => [b.target, b.line]), [['./.claude/hooks/gone.sh', wanted]]);
  const other = fixture({ 'project/.claude/settings.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"sh .\\u002fa/x.sh"}]}]}}' });
  assert.deepEqual((await claudeHook(other)({ projectPath: other.project })).broken.map((b) => [b.target, b.line]), [['./a/x.sh', null]], 'no line rather than a wrong one');
});
