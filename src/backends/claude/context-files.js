'use strict';
// backends/claude/context-files.js — what Claude Code puts into a session's context from files, when, and up to which size
// (#964, spec 57). The shape of the answer is documented in `../context-files.js`.
//
// Source of the rules and numbers: code.claude.com/docs/en/memory, /skills and /sub-agents, read 2026-12-28 with Claude Code
// 2.1.357 installed. Measured on it the same day (one Haiku turn): CLAUDE.md, .claude/CLAUDE.md and CLAUDE.local.md of one
// folder all load, AGENTS.md beside them does not, and text behind a block comment on its line stays.
//
// Not read: `claudeMdExcludes`, the managed policy file, `--add-dir`. The first is named in the notes.

const os = require('os');
const path = require('path');

const { createReader, splitFrontmatter, lineCount, linesOf, foldersBetween, deadHooks } = require('../context-files');
const { repoOfGitdir, worktreeDirsIn } = require('../../shared/worktree-path');
const { parseSpec, windowFor } = require('./model-windows');

const ADVISED_LINES = 200;           // per instruction file or rule that loads at the start
const WARNED_CHARS_200K = 40000;     // per such file; the CLI warns above it with a 200K window
const ADVISED_SKILL_LINES = 500;     // per SKILL.md
const MAX_DESCRIPTION = 1536;        // description plus when_to_use, in the skill listing
const MEMORY_LINES = 200;            // MEMORY.md: the first 200 lines or 25 KB, whichever comes first
const MEMORY_BYTES = 25 * 1024;
const MAX_IMPORT_HOPS = 4;
// A file that loads on demand is cut above this many characters.
const DEMAND_LIMIT_200K = 40000;
const DEMAND_LIMIT_1M = 150000;
const DEMAND_LIMIT_1M_46 = 200000;   // Opus 4.6 and Sonnet 4.6 at 1M
const MODELS_46 = new Set(['claude-opus-4-6', 'claude-sonnet-4-6']);
const OWN_NAMES = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'];
const AGENTS_NAMES = ['AGENTS.md', path.join('.claude', 'AGENTS.md')];
// An import without a folder is taken for a file only with one of these, so `@john.doe` stays a name.
const TEXT_FILE = /\.(?:mdx?|markdown|txt|json[c5]?|ya?ml|toml|ini|cfg|csv|xml|html?|[cm]?[jt]sx?|py|rb|go|rs|java|sh|ps1|sql)$/i;

const num = (n) => n.toLocaleString('en-US');

/** The command hooks of one settings file. With `args` the CLI starts `command` itself; without, a shell reads it as a line. */
function commandHooks(settings) {
  const out = [];
  const events = settings.hooks && typeof settings.hooks === 'object' ? Object.values(settings.hooks) : [];
  for (const group of events.flat()) {
    for (const h of group && Array.isArray(group.hooks) ? group.hooks : []) {
      if (h && h.type === 'command' && typeof h.command === 'string') out.push(Array.isArray(h.args) ? [h.command, ...h.args] : h.command);
    }
  }
  return out;
}

/** The limit for a file that loads on demand, or null when no spec names a model whose window is known. */
function demandLimit(specs) {
  for (const spec of specs) {
    const parsed = parseSpec(spec);
    const window = parsed && windowFor(parsed.model, parsed.oneM);
    if (!window) continue;
    if (window <= 200000) return DEMAND_LIMIT_200K;
    return MODELS_46.has(parsed.model) ? DEMAND_LIMIT_1M_46 : DEMAND_LIMIT_1M;
  }
  return null;
}

function demandFlags(chars, limit) {
  const cut = 'Claude loads only the start and is told to read the rest.';
  if (limit) return chars > limit ? [{ level: 'limit', text: `Over ${num(limit)} characters. ${cut}` }] : [];
  if (chars > DEMAND_LIMIT_1M) return [{ level: 'limit', text: `Over ${num(DEMAND_LIMIT_1M)} characters. ${cut}` }];
  if (chars > DEMAND_LIMIT_200K) {
    return [{ level: 'depends', text: `Over ${num(DEMAND_LIMIT_200K)} characters. With a 200K context window ${cut}` }];
  }
  return [];
}

function startFlags(text, chars, limit) {
  const flags = [];
  const n = lineCount(text);
  if (n > ADVISED_LINES) {
    flags.push({ level: 'advice', text: `${num(n)} lines. Claude Code's guide advises under ${ADVISED_LINES}: a long file is followed less closely.` });
  }
  if (limit === DEMAND_LIMIT_200K && chars > WARNED_CHARS_200K) {
    flags.push({ level: 'advice', text: `Over ${num(WARNED_CHARS_200K)} characters. Claude Code warns about that with a 200K context window.` });
  }
  return flags;
}

/** The lines of an instruction file without its block-level HTML comments, which the CLI takes out: `{ line, n, code }`. */
function visibleLines(text) {
  const out = [];
  let inside = false;
  for (const l of linesOf(text)) {
    if (!inside && (l.code || !/^\s*<!--/.test(l.line))) { out.push(l); continue; }
    inside = true;
    const end = l.line.indexOf('-->');
    if (end < 0) continue;
    inside = false;
    const rest = l.line.slice(end + 3).trim();
    if (rest) out.push({ ...l, line: rest });
  }
  return out;
}
const withoutComments = (text) => visibleLines(text).map((l) => l.line).join('\n');

/** The `@path` imports of one file outside code and comments: `{ target, line }`. */
function importsOf(text) {
  const out = [];
  for (const { line, n, code } of visibleLines(text)) {
    if (code || !line.includes('@') || line.length > 20000) continue;
    const plain = line.replace(/`[^`]*`/g, (s) => ' '.repeat(s.length));
    for (const m of plain.matchAll(/(?:^|\s)@((?:\\ |[^\s\\]){1,500})/g)) {
      const target = m[1].replace(/\\ /g, ' ').replace(/[.,;:!?)]+$/, '');
      if (TEXT_FILE.test(target) || (target.includes('/') && /\.[A-Za-z0-9]{1,8}$/.test(target))) out.push({ target, line: n });
    }
  }
  return out;
}

function resolveImport(target, fromFile) {
  if (target.startsWith('~/')) return path.join(os.homedir(), target.slice(2));
  return path.resolve(path.dirname(fromFile), target);
}

/** The folders above the project whose files load too; the filesystem root is skipped by the CLI. */
function parentsOf(projectPath, top) {
  const out = [];
  for (let dir = path.dirname(projectPath); path.dirname(dir) !== dir && dir !== top; dir = path.dirname(dir)) out.unshift(dir);
  return out;
}

function parsed(answer) {
  if (!answer.text) return {};
  try { const v = JSON.parse(answer.text); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

/**
 * @param {object} deps the descriptor's own answers, handed in so there is one of each: `{ claudeHome(), storeDirOf(projectPath),
 *   modelSpecs(model, configured), settingsFiles(projectPath), listPlugins({ projectPath }) }`, and `top` in a test: nothing above that folder is looked at
 */
function createContextFiles(deps) {
  return async function contextFiles({ projectPath = null, model = null } = {}) {
    const home = deps.claudeHome();
    const userDir = os.homedir(); // compared with, never read from: the CLI's files come from `home`
    const reader = createReader([projectPath, home]);
    const files = [];
    const broken = [];
    const notes = ['Files that claudeMdExcludes switches off are counted as if they loaded.'];
    const seen = new Set();
    const keyOf = (p) => path.normalize(p).toLowerCase();
    // What the folder above the user's own `.claude` holds under that name is the user's, not a project's, even for a project below
    // it, and also when this app runs on an isolated home.
    const isUserHome = (dir) => keyOf(dir) === keyOf(userDir) || keyOf(path.join(dir, '.claude')) === keyOf(home);
    // Highest precedence first: local, project, user. The choice of instruction files is read from the user's file only.
    const settingsTexts = await Promise.all(deps.settingsFiles(projectPath).map((f) => reader.read(f)));
    const settings = settingsTexts.map(parsed);
    const limit = demandLimit(deps.modelSpecs(model, settings.map((s) => s.model).filter((m) => typeof m === 'string' && m.trim())));
    const setting = (key) => { const s = settings.find((x) => x[key] !== undefined); return s ? s[key] : undefined; };
    const plugin = (settings[settings.length - 1].pluginConfigs || {});
    const chosen = ['cc-plugin-agents-md@builtin', 'agents-md@builtin'].map((id) => plugin[id] && plugin[id].options && plugin[id].options.instructionFiles).find(Boolean)
      || 'claude-md-or-agents-md';
    const overrides = Object.assign({}, ...settings.map((s) => s.skillOverrides || {}).reverse());

    const nameOf = (p) => {
      for (const [base, prefix] of [[projectPath, ''], [home, '~/.claude/']]) {
        if (!base) continue;
        const rel = path.relative(base, p);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return prefix + rel.split(path.sep).join('/');
      }
      return projectPath ? path.relative(projectPath, p).split(path.sep).join('/') : p.split(path.sep).slice(-2).join('/');
    };

    /** Take a file once: its text, or null when it is not there, was left out, or was taken before. */
    async function take(file) {
      if (seen.has(keyOf(file))) return null;
      const answer = await reader.read(file);
      if (answer.text == null) return null;
      seen.add(keyOf(file));
      return answer.text;
    }

    /** One instruction file or rule; `paths` in a rule's frontmatter makes it load on demand. Its imports load with it. */
    async function addInstruction(file, { scope, kind, onDemand = false, hop = 0 }) {
      const text = await take(file);
      if (text == null) return;
      const front = kind === 'rule' ? splitFrontmatter(text) : { fields: {}, body: text };
      const demand = onDemand || (kind === 'rule' && !!front.fields.paths);
      const chars = withoutComments(front.body).length;
      files.push({
        path: file, name: nameOf(file), scope, kind, load: demand ? 'on-demand' : 'always', text,
        always: demand ? 0 : chars, onDemand: demand ? chars : 0,
        flags: demand ? demandFlags(chars, limit) : startFlags(front.body, chars, limit),
      });
      if (hop >= MAX_IMPORT_HOPS) return;
      for (const { target, line } of importsOf(text)) {
        const wanted = resolveImport(target, file);
        await addInstruction(wanted, { scope, kind: 'import', onDemand: demand, hop: hop + 1 });
        if (seen.has(keyOf(wanted)) || await reader.exists(wanted)) continue;
        // `@types/node.js` is a package: without a text file's ending the folder at least has to be there.
        if (/\.(?:mdx?|markdown|txt)$/i.test(target) || await reader.exists(path.dirname(wanted))) broken.push({ path: file, line, target });
      }
    }

    async function addRules(dir, scope, onDemand = false) {
      const found = await reader.walk(dir, (n) => /\.md$/i.test(n), { followLinks: true });
      for (const file of found.files.sort()) await addInstruction(file, { scope, kind: 'rule', onDemand });
    }

    /** A skill, command or agent: its name and description are listed at the start, the rest comes with its use. */
    async function addListed(file, { kind, scope, name, fromPlugin = false, nested = false }) {
      const text = await take(file);
      if (text == null) return;
      const { fields, body } = splitFrontmatter(text);
      const isAgent = kind === 'agent';
      const firstLine = () => (body.split('\n').find((l) => l.trim()) || '').trim();
      const said = [fields.description || (isAgent ? '' : firstLine()), isAgent ? '' : fields.when_to_use].filter((v) => typeof v === 'string' && v).join(' ').trim();
      const flags = [];
      if (!isAgent && said.length > MAX_DESCRIPTION) {
        flags.push({ level: 'limit', text: `The description has ${num(said.length)} characters and is cut at ${num(MAX_DESCRIPTION)}.` });
      }
      if (kind === 'skill' && lineCount(body) > ADVISED_SKILL_LINES) {
        flags.push({ level: 'advice', text: `${num(lineCount(body))} lines. Claude Code's guide advises under ${ADVISED_SKILL_LINES}, with details in files beside it.` });
      }
      const override = isAgent || fromPlugin ? undefined : overrides[name];
      const hidden = nested || (!isAgent && fields['disable-model-invocation'] === true) || override === 'off' || override === 'user-invocable-only';
      const shown = override === 'name-only' ? 0 : isAgent ? said.length : Math.min(said.length, MAX_DESCRIPTION);
      files.push({ path: file, name, scope, kind, load: nested ? 'on-demand' : 'listing', text, always: hidden ? 0 : name.length + shown, onDemand: body.length, flags });
    }

    async function addFolder(dir, { kind, scope, prefix = '', fromPlugin = false, nested = false }) {
      const isSkill = kind === 'skill';
      const found = await reader.walk(dir, (n) => (isSkill ? n === 'SKILL.md' : /\.md$/i.test(n)), { followLinks: true, keepTop: true, skipDir: (n) => n.startsWith('.') });
      const folders = new Set(isSkill ? found.files.map((f) => path.dirname(f)) : []);
      const inOther = (f) => { for (let at = path.dirname(path.dirname(f)); at.length > dir.length; at = path.dirname(at)) if (folders.has(at)) return true; return false; };
      for (const file of found.files.sort()) {
        if (isSkill && inOther(file)) continue; // a template inside a skill is not a skill
        await addListed(file, { kind, scope, fromPlugin, nested, name: prefix + (kind === 'skill' ? path.basename(path.dirname(file)) : path.basename(file, path.extname(file))) });
      }
    }

    const atStart = chosen !== 'managed-only';
    if (atStart) {
      await addInstruction(path.join(home, 'CLAUDE.md'), { scope: 'global', kind: 'instructions' });
      await addRules(path.join(home, 'rules'), 'global');
    }

    let repo = null;
    if (projectPath) {
      repo = await reader.repoRootOf(projectPath);
      const chain = [...parentsOf(projectPath, deps.top), projectPath];
      const own = [];
      for (const dir of chain) {
        for (const n of OWN_NAMES) {
          if (isUserHome(dir) && n === OWN_NAMES[1]) continue;
          const answer = await reader.read(path.join(dir, n));
          if (answer.skipped === 'size' || (answer.text && answer.text.trim())) own.push(path.join(dir, n)); // an empty one does not count (measured on 2.1.296)
        }
      }
      const readsAgents = chosen === 'claude-md-and-agents-md' || (chosen === 'claude-md-or-agents-md' && !own.length);
      if (atStart) {
        for (const file of own) await addInstruction(file, { scope: 'project', kind: 'instructions' });
        if (readsAgents) for (const dir of chain) for (const n of AGENTS_NAMES) await addInstruction(path.join(dir, n), { scope: 'project', kind: 'instructions' });
      }
      await addRules(path.join(projectPath, '.claude', 'rules'), 'project');
      await addNested(readsAgents);
      await addMemory();
    }

    /** What a subfolder holds loads once Claude works there: its instruction files, rules and skills. */
    async function addNested(readsAgents) {
      const mine = path.join(projectPath, '.claude');
      const wants = (n, p) => ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'SKILL.md'].includes(n) || /[\\/]\.claude[\\/]rules[\\/].*\.md$/i.test(p);
      const copies = new Set(worktreeDirsIn(projectPath).map((p) => path.normalize(p)));
      const found = await reader.walk(projectPath, wants, { skipDir: (_n, p) => p === mine || copies.has(p) });
      const own = (p) => folderOf(p) === projectPath; // decided at the start, not here
      const inClaude = (p) => /[\\/]\.claude[\\/]/.test(p.slice(projectPath.length));
      const folderOf = (p) => (path.basename(path.dirname(p)) === '.claude' ? path.dirname(path.dirname(p)) : path.dirname(p));
      const instructions = found.files.filter((p) => ['CLAUDE.md', 'CLAUDE.local.md'].includes(path.basename(p)) && (!inClaude(p) || path.basename(path.dirname(p)) === '.claude') && !own(p));
      const withOwn = new Set(instructions.map(folderOf));
      for (const p of instructions.sort()) await addInstruction(p, { scope: 'project', kind: 'instructions', onDemand: true });
      for (const p of found.files.sort()) {
        const n = path.basename(p);
        if (n === 'AGENTS.md' && !own(p) && !inClaude(p) && readsAgents && !withOwn.has(folderOf(p))) await addInstruction(p, { scope: 'project', kind: 'instructions', onDemand: true });
        else if (/[\\/]\.claude[\\/]rules[\\/]/.test(p)) await addInstruction(p, { scope: 'project', kind: 'rule', onDemand: true });
        else if (n === 'SKILL.md' && /[\\/]\.claude[\\/]skills[\\/]/.test(p)) await addListed(p, { kind: 'skill', scope: 'project', nested: true, name: nameOf(p).replace(/\/?\.claude\/skills\//, ':').replace(/\/SKILL\.md$/, '') });
      }
      if (found.truncated) notes.push('The project is too large to look through every folder for files of its own that load there.');
    }

    /** The repository's main checkout: in a worktree `.git` is a file that names it. */
    async function mainRepoOf(root) {
      if (!root) return null;
      const { text } = await reader.read(path.join(root, '.git'));
      const m = /^gitdir:\s*(.+)$/m.exec(text || '');
      return (m && repoOfGitdir(path.resolve(root, m[1].trim()))) || root;
    }

    /** The memory index. One folder per repository, shared by its worktrees and subfolders. */
    async function addMemory() {
      if (setting('autoMemoryEnabled') === false) return;
      const dir = setting('autoMemoryDirectory');
      const own = typeof dir === 'string' && dir ? (dir.startsWith('~/') ? path.join(os.homedir(), dir.slice(2)) : path.resolve(projectPath, dir))
        : path.join(deps.storeDirOf((await mainRepoOf(repo)) || projectPath), 'memory');
      const file = path.join(own, 'MEMORY.md');
      const text = await take(file);
      if (text == null) return;
      const head = text.split('\n').slice(0, MEMORY_LINES).join('\n');
      const loaded = Buffer.byteLength(head) > MEMORY_BYTES ? Buffer.from(head).subarray(0, MEMORY_BYTES).toString('utf8') : head;
      files.push({
        path: file, name: 'memory/MEMORY.md', scope: 'project', kind: 'memory', load: 'always', text, always: loaded.length, onDemand: 0,
        flags: loaded.length < text.trimEnd().length ? [{ level: 'limit', text: `Only the first ${MEMORY_LINES} lines or 25 KB load at the start.` }] : [],
      });
    }

    for (const [folder, kind] of [['skills', 'skill'], ['agents', 'agent'], ['commands', 'command']]) {
      await addFolder(path.join(home, folder), { kind, scope: 'global' });
    }
    // The folders above the project count too, up to the repository root.
    for (const dir of projectPath ? foldersBetween(repo || projectPath, projectPath) : []) {
      if (isUserHome(dir)) continue;
      for (const [folder, kind] of [['skills', 'skill'], ['agents', 'agent'], ['commands', 'command']]) {
        await addFolder(path.join(dir, '.claude', folder), { kind, scope: 'project' });
      }
    }
    // The plugin list reads the project's settings files itself, so it is asked for the project only when those may be touched.
    const asked = projectPath && (await Promise.all(deps.settingsFiles(projectPath).map((f) => reader.mayTouch(f)))).every(Boolean) ? projectPath : null;
    for (const p of deps.listPlugins({ projectPath: asked }).plugins || []) {
      if (p.state !== 'enabled') continue;
      for (const [folder, kind] of [['skills', 'skill'], ['agents', 'agent'], ['commands', 'command']]) {
        await addFolder(path.join(p.path, folder), { kind, scope: p.scope === 'project' ? 'project' : 'global', prefix: p.name + ':', fromPlugin: true });
      }
    }

    // Hooks run from the folder the session is in, so a relative path is only judged for a project's own settings.
    if (setting('disableAllHooks') !== true) {
      const vars = { CLAUDE_PROJECT_DIR: projectPath, REPO_ROOT: projectPath && await reader.repoRootOf(projectPath) };
      const looked = new Set();
      for (const [i, file] of deps.settingsFiles(projectPath).entries()) {
        const commands = looked.has(keyOf(file)) ? [] : commandHooks(settings[i]);
        looked.add(keyOf(file));
        if (!commands.length) continue;
        const scope = keyOf(path.dirname(file)) === keyOf(home) ? 'global' : 'project';
        const dead = await deadHooks(reader, settingsTexts[i].text, commands, { vars, folder: scope === 'project' ? projectPath : null });
        for (const row of dead.rows) broken.push({ path: file, name: nameOf(file), scope, kind: 'hook', ...row });
        if (dead.cut) notes.push(`${nameOf(file)} holds more hooks than are looked at.`);
      }
    }

    return { files, broken, notes: [...notes, ...reader.skippedNotes()] };
  };
}

module.exports = { createContextFiles, _importsOf: importsOf, _withoutComments: withoutComments, _demandLimit: demandLimit };
