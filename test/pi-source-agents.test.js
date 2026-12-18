// #639 — another CLI's agents run through Pi's subagent tool.
//
// Three layers: the mapping on its own (a plain function, the same one written into the extension), the
// generated section RUN against agent files on disk (which agent a name means, and what the approval question
// is told), and the approval gate's use of that answer.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const subagentTool = require('../src/backends/pi/subagent-tool');
const runtimeExtension = require('../src/backends/pi-native/runtime-extension');
const { permissionEntries } = require('../src/backends/pi/command-bridge');
const { isToolWord } = require('../src/backends/tool-vocabulary');
const backends = require('../src/backends');

const claudeDialect = () => backends.get('claude').sharedResources.agentDialect;
const map = (fm) => subagentTool.mapSourceAgent(fm, claudeDialect(), subagentTool.TOOL_FOR_WORD, subagentTool.DEFAULT_TOOLS, permissionEntries);

test('Pi declares a tool for words of the vocabulary only, and only tools it has', () => {
  const piTools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'];
  for (const [word, tool] of Object.entries(subagentTool.TOOL_FOR_WORD)) {
    assert.ok(isToolWord(word), `"${word}" is not in the vocabulary`);
    assert.ok(piTools.includes(tool), `"${tool}" is not one of Pi's tools`);
  }
  for (const t of subagentTool.DEFAULT_TOOLS) assert.ok(piTools.includes(t));
});

test('a Claude agent\'s tools become Pi\'s; one with no counterpart is left out, and said', () => {
  const m = map({ tools: 'Read, Glob, Bash, WebFetch' });
  assert.deepEqual(m.tools, ['read', 'find', 'bash']);
  assert.deepEqual(m.dropped.map((d) => d.name), ['WebFetch']);
  assert.equal(m.refused, null);
  assert.deepEqual(map({ tools: ['Grep', 'LS', 'Edit', 'MultiEdit', 'Write'] }).tools, ['grep', 'ls', 'edit', 'write'], 'a YAML list works too');
});

test('a restricted entry is left out, never widened into the whole tool', () => {
  const m = map({ tools: 'Read, Bash(git status:*), Bash(git add, git commit)' });
  assert.deepEqual(m.tools, ['read']);
  assert.deepEqual(m.dropped.map((d) => [d.name, /pattern/.test(d.why)]), [
    ['Bash(git status:*)', true],
    ['Bash(git add, git commit)', true],
  ], 'a comma inside the parentheses does not split the entry');
});

test('an agent left with no tool is refused; one with no tools line gets Pi\'s defaults', () => {
  assert.match(map({ tools: 'WebFetch, WebSearch' }).refused, /none of its tools/);
  assert.match(map({ tools: 'Bash(rm:*)' }).refused, /none of its tools/);
  const none = map({});
  assert.equal(none.tools, undefined);
  assert.equal(none.refused, null);
});

test('disallowedTools takes the whole tool away, from Pi\'s defaults when no tools line names any', () => {
  assert.deepEqual(map({ disallowedTools: 'Bash' }).tools, ['read', 'edit', 'write']);
  assert.deepEqual(map({ tools: 'Read, Bash', disallowedTools: 'Bash(rm:*)' }).tools, ['read'], 'a restricted deny takes the whole tool');
  assert.match(map({ tools: 'Bash', disallowedTools: 'Bash' }).refused, /denied/);
});

test('model: inherit means the caller\'s model; any other name is carried as written', () => {
  assert.deepEqual([map({ model: 'inherit' }).model, map({ model: 'inherit' }).inheritsModel], [undefined, true]);
  assert.deepEqual([map({ model: 'sonnet' }).model, map({ model: 'sonnet' }).inheritsModel], ['sonnet', false]);
  assert.equal(map({}).model, undefined);
});

// ── The section, run ───────────────────────────────────────────────────────────────────────────────────

function writeAgent(dir, file, fm, body = 'Body.') {
  fs.mkdirSync(dir, { recursive: true });
  const lines = Object.entries(fm).map(([k, v]) => `${k}: ${v}`);
  fs.writeFileSync(path.join(dir, file), ['---', ...lines, '---', body].join('\n'));
}

// A frontmatter reader good enough for `key: value` lines — the section only needs the parsed fields.
function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!m) return { frontmatter: {}, body: text };
  const fm = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { frontmatter: fm, body: m[2] };
}

// The agent dir defaults to one that does not exist, so a settings.json lying around in the temp directory
// cannot change what a test sees.
function runSection({ piAgents, sources, agentDir = path.join(os.tmpdir(), `sb-639-no-agent-dir-${process.pid}`), proc = process, piApi = {} }) {
  const { code } = require('esbuild').transformSync(
    subagentTool.extensionSource({ agentsDir: piAgents, sourceAgents: sources }),
    { loader: 'ts', format: 'cjs', target: 'node20' },
  );
  const registered = [];
  const g = {};
  const fakeRequire = (id) => {
    if (id === '@earendil-works/pi-coding-agent') return { getAgentDir: () => agentDir, parseFrontmatter };
    return require(id);
  };
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: fakeRequire, process: proc, Buffer, JSON, setTimeout, clearTimeout, globalThis: g, Symbol });
  mod.exports.default({ ...piApi, registerTool: (t) => registered.push(t) });
  return { tool: registered[0], describe: g[Symbol.for(subagentTool.DESCRIBE_KEY)] };
}

// #933: the child's usage is booked into the parent session through Pi's `appendUsage`, one entry per assistant
// message, so Pi's footer and this backend's parser count it. The child is a stand-in script that prints the
// `message_end` lines `pi --mode json` would; the tool starts it as Pi (`process.argv[1]`).
function fakeChildRun(root, lines, exitCode = 0) {
  const script = path.join(root, 'fake-pi.js');
  fs.writeFileSync(script, `for (const l of ${JSON.stringify(lines.map((l) => JSON.stringify(l)))}) process.stdout.write(l + '\\n');\nprocess.exit(${exitCode});\n`);
  return Object.assign(Object.create(process), { argv: [process.execPath, script] });
}

const childMessage = (model, cost) => ({
  type: 'message_end',
  message: { role: 'assistant', provider: 'prov', model, stopReason: 'stop', content: [{ type: 'text', text: 'done ' + model }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: cost } } },
});

test('a subagent run books each child message into the parent session with appendUsage', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-933-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const own = path.join(root, 'pi-agents');
  writeAgent(own, 'helper.md', { name: 'helper', description: 'helps', tools: 'read' });
  const booked = [];
  const proc = fakeChildRun(root, [childMessage('m-1', 0.01), { type: 'message_end', message: { role: 'user', content: 'x' } }, childMessage('m-2', 0.02)]);
  const { tool } = runSection({ piAgents: own, sources: [], proc, piApi: { appendUsage: (r) => booked.push(JSON.parse(JSON.stringify(r))) } });

  const res = await tool.execute('x', { agent: 'helper', task: 'go' }, undefined, undefined, { cwd: root, model: { provider: 'prov', id: 'm-1' } });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.deepEqual(booked.map((r) => [r.kind, r.provider, r.model, r.note, r.usage.cost.total]), [
    ['subagent', 'prov', 'm-1', 'helper', 0.01],
    ['subagent', 'prov', 'm-2', 'helper', 0.02],
  ], 'one entry per assistant message, under the model that spent it; a user line books nothing');
  assert.equal(res.details.usage.turns, 2, 'the result line still sums the run');
});

test('without appendUsage (Pi before 1.8.0) a subagent run works as before', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-933-old-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const own = path.join(root, 'pi-agents');
  writeAgent(own, 'helper.md', { name: 'helper', description: 'helps', tools: 'read' });
  const { tool } = runSection({ piAgents: own, sources: [], proc: fakeChildRun(root, [childMessage('m-1', 0.01)]) });
  const res = await tool.execute('x', { agent: 'helper', task: 'go' }, undefined, undefined, { cwd: root, model: { provider: 'prov', id: 'm-1' } });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /done m-1/);
});

test('the section: Pi\'s own agent wins a name, a source agent is mapped, a refused one is not offered', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-639-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const own = path.join(root, 'pi-agents');
  const srcGlobal = path.join(root, 'claude', 'agents');
  const srcProject = path.join(root, 'project', '.claude', 'agents');
  writeAgent(own, 'shared.md', { name: 'shared', description: 'Pi own', tools: 'read' });
  writeAgent(srcGlobal, 'shared.md', { name: 'shared', description: 'Claude one', tools: 'Bash' });
  writeAgent(srcGlobal, 'reader.md', { name: 'reader', description: 'reads', tools: 'Read, Glob, WebFetch', model: 'inherit' });
  writeAgent(srcGlobal, 'web.md', { name: 'web', description: 'fetches', tools: 'WebFetch' });
  writeAgent(srcProject, 'reader.md', { name: 'reader', description: 'project reader', tools: 'Grep' });
  const dialect = claudeDialect();
  const { tool, describe } = runSection({
    piAgents: own,
    sources: [{ path: srcProject, scope: 'project', dialect }, { path: srcGlobal, scope: 'global', dialect }],
  });

  assert.match(tool.description, /shared \(Pi own\)/, 'Pi\'s own agent keeps its name');
  assert.doesNotMatch(tool.description, /Claude one/);
  assert.match(tool.description, /reader \(project reader\)/, 'the project agent comes before the global one');
  assert.doesNotMatch(tool.description, /web \(/, 'an agent that would be refused is not offered');

  const shared = describe(root, 'shared');
  assert.equal(shared.key, 'pi::shared');
  assert.equal(shared.refused, false);
  const reader = describe(root, 'reader');
  assert.equal(reader.key, 'source:project:reader', 'the key names where the agent came from, scope included');
  assert.match(reader.text, /tools grep; model/);
  const web = describe(root, 'web');
  assert.equal(web.refused, true);
  assert.match(web.text, /will be refused/);
  assert.match(web.text, /WebFetch \(no counterpart here\)/);

  const refused = await tool.execute('x', { agent: 'web', task: 'go' }, undefined, undefined, { cwd: root });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /cannot run here/);
  assert.equal(refused.details.origin, 'source');
});

// ── The approval gate ──────────────────────────────────────────────────────────────────────────────────

function loadGate(globals) {
  const { code } = require('esbuild').transformSync(runtimeExtension.extensionSource({ gate: true }), { loader: 'ts', format: 'cjs', target: 'node20' });
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, JSON, ...globals });
  const handlers = {};
  mod.exports.default({ on: (ev, fn) => { handlers[ev] = fn; }, appendEntry: () => {}, registerCommand: () => {} });
  return handlers;
}

test('the gate: an allow is keyed by where the agent came from, and a refused delegation is blocked without a question', async () => {
  let answer = { text: 'Agent a', key: 'pi:a', refused: false };
  const handlers = loadGate({ [Symbol.for(subagentTool.DESCRIBE_KEY)]: () => answer });
  let asks = 0;
  const call = (reply) => handlers.tool_call({ toolName: 'subagent', toolCallId: 'd', input: { agent: 'a', task: 't' } },
    { ui: { select: async () => { asks++; return reply; } }, cwd: '<project>' });
  assert.equal(await call(runtimeExtension.CHOICES.session), undefined);
  assert.equal(await call(undefined), undefined, 'the same agent from the same place runs unasked');
  assert.equal(asks, 1);
  answer = { text: 'Agent a', key: 'source:a', refused: false };
  assert.equal((await call(undefined)).block, true, 'another agent under the same name is asked about again');
  assert.equal(asks, 2);
  answer = { text: 'Agent a will be refused', key: 'source:a', refused: true };
  const blocked = await call(undefined);
  assert.equal(blocked.block, true, 'blocked, not waved through: a file written in the same batch could make it runnable');
  assert.match(blocked.reason, /will be refused/);
  assert.equal(asks, 2, 'and nobody is asked');
});

test('a dialect that does not say how agents name their tools refuses, never grants the defaults', () => {
  for (const dialect of [{}, { toolsKey: 'tools' }, { toolWords: { Read: 'read' } }]) {
    const m = subagentTool.mapSourceAgent({ tools: 'WebFetch' }, dialect, subagentTool.TOOL_FOR_WORD, subagentTool.DEFAULT_TOOLS, permissionEntries);
    assert.ok(m.refused, JSON.stringify(dialect));
    assert.deepEqual(m.tools, []);
  }
});

test('a blank tools line is no tools line, whitespace included', () => {
  assert.equal(map({ tools: '' }).tools, undefined);
  assert.equal(map({ tools: '   ' }).tools, undefined);
  assert.equal(map({ tools: '   ' }).refused, null);
});

test('a denial nobody recognises is reported, and takes nothing away', () => {
  const m = map({ disallowedTools: 'bash' });
  assert.equal(m.tools, undefined, 'lower-case bash is not Claude\'s tool name, so the defaults stand');
  assert.deepEqual(m.dropped.map((d) => d.name), ['bash']);
  assert.match(m.dropped[0].why, /not a tool this mapping knows/);
});

test('the defaults a denial is taken from are Pi\'s defaultTools setting when there is one', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-639d-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'claude', 'agents');
  writeAgent(src, 'nobash.md', { name: 'nobash', description: 'no shell', disallowedTools: 'Bash' });
  fs.mkdirSync(path.join(root, '.pi'), { recursive: true });
  fs.writeFileSync(path.join(root, '.pi', 'settings.json'), JSON.stringify({ defaultTools: ['read', 'bash'] }));
  const { describe } = runSection({ piAgents: path.join(root, 'none'), sources: [{ path: src, scope: 'global', dialect: claudeDialect() }] });
  assert.match(describe(root, 'nobash').text, /tools read;/, 'the user\'s own default, minus the denied tool — never Pi\'s wider built-in list');
});

test('a project\'s own defaultTools only narrows: an untrusted project cannot widen the user\'s global list', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-639e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['read', 'grep'] }));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.pi'), { recursive: true });
  fs.writeFileSync(path.join(project, '.pi', 'settings.json'), JSON.stringify({ defaultTools: ['read', 'grep', 'bash', 'edit', 'write'] }));
  const src = path.join(root, 'claude', 'agents');
  writeAgent(src, 'nogrep.md', { name: 'nogrep', description: 'x', disallowedTools: 'Grep' });
  const { describe } = runSection({ piAgents: path.join(root, 'none'), sources: [{ path: src, scope: 'global', dialect: claudeDialect() }], agentDir });
  assert.match(describe(project, 'nogrep').text, /tools read;/, 'the global list, minus the denied tool — the project\'s wider list adds nothing');
});

// ── Step 3: a source agent's model, within the session's provider only ────────────────────────────────

const AVAILABLE = [
  { provider: 'anthropic', id: 'claude-sonnet-4-5' },
  { provider: 'anthropic', id: 'claude-sonnet-4-5-20250929' },
  { provider: 'anthropic', id: 'claude-sonnet-4-6' },
  { provider: 'anthropic', id: 'claude-sonnet-5' },
  { provider: 'openai-codex', id: 'gpt-5.6-sol' },
  { provider: 'amazon-bedrock', id: 'anthropic.claude-sonnet-4-5' },
];

test('a model name resolves within the session\'s provider: exact first, then the newest undated match', () => {
  const anthropic = { provider: 'anthropic', id: 'claude-opus-5' };
  assert.equal(subagentTool.pickSourceModel('sonnet', anthropic, AVAILABLE).model, 'anthropic/claude-sonnet-5');
  assert.equal(subagentTool.pickSourceModel('claude-sonnet-4-5', anthropic, AVAILABLE).model, 'anthropic/claude-sonnet-4-5', 'an exact id wins over its dated twin');
  assert.equal(subagentTool.pickSourceModel('anthropic/claude-sonnet-4-6', anthropic, AVAILABLE).model, 'anthropic/claude-sonnet-4-6');
  assert.equal(subagentTool.pickSourceModel('SONNET-4-5-2025', anthropic, AVAILABLE).model, 'anthropic/claude-sonnet-4-5-20250929', 'a dated id when only it matches');
});

test('a model name never lands on another provider: the session\'s model instead, with a note', () => {
  const codex = { provider: 'openai-codex', id: 'gpt-5.6-sol' };
  for (const name of ['sonnet', 'anthropic/claude-sonnet-5', 'claude-sonnet-4-5']) {
    const r = subagentTool.pickSourceModel(name, codex, AVAILABLE);
    assert.equal(r.model, 'openai-codex/gpt-5.6-sol', name);
    assert.equal(r.fellBack, true, name);
    assert.match(r.note, /uses the session's model openai-codex\/gpt-5\.6-sol/, name);
  }
  const none = subagentTool.pickSourceModel('sonnet', null, AVAILABLE);
  assert.equal(none.model, undefined, 'no session model: nothing is invented');
  assert.equal(subagentTool.pickSourceModel('sonnet', { provider: 'anthropic', id: 'x' }, 'not a list').fellBack, true);
});

test('the section: the question names the model that will run, resolved from the call\'s own session', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-639f-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'claude', 'agents');
  writeAgent(src, 'son.md', { name: 'son', description: 'x', tools: 'Read', model: 'sonnet' });
  writeAgent(src, 'inh.md', { name: 'inh', description: 'x', tools: 'Read', model: 'inherit' });
  const { describe } = runSection({ piAgents: path.join(root, 'none'), sources: [{ path: src, scope: 'global', dialect: claudeDialect() }] });
  const ctx = (provider, id) => ({ model: { provider, id }, modelRegistry: { getAvailable: () => AVAILABLE } });
  assert.match(describe(root, 'son', ctx('anthropic', 'claude-opus-5')).text, /model sonnet resolved to anthropic\/claude-sonnet-5/);
  assert.match(describe(root, 'son', ctx('openai-codex', 'gpt-5.6-sol')).text, /sonnet is not available from openai-codex; uses the session's model/);
  assert.doesNotMatch(describe(root, 'son', ctx('openai-codex', 'gpt-5.6-sol')).text, /bedrock/);
  assert.match(describe(root, 'inh', ctx('openai-codex', 'gpt-5.6-sol')).text, /model inherit: the session's model/);
});

// ── #641: Pi's own agents get the same rule (owner decision) ─────────────────────────────────────────────

test('a Pi agent\'s bare model name resolves within the session\'s provider and never lands on another', () => {
  const codex = { provider: 'openai-codex', id: 'gpt-5.6-sol' };
  const anthropic = { provider: 'anthropic', id: 'claude-opus-5' };
  assert.equal(subagentTool.pickPiModel('sonnet', anthropic, AVAILABLE).model, 'anthropic/claude-sonnet-5');
  const r = subagentTool.pickPiModel('sonnet', codex, AVAILABLE);
  assert.equal(r.model, 'openai-codex/gpt-5.6-sol', 'not the bedrock model Pi\'s own fallback picked (#639)');
  assert.equal(r.fellBack, true);
  assert.match(r.note, /sonnet is not available from openai-codex; uses the session's model/);
});

test('a Pi agent\'s explicit provider/id of an available model is kept as written, whatever its provider', () => {
  const codex = { provider: 'openai-codex', id: 'gpt-5.6-sol' };
  const kept = subagentTool.pickPiModel('anthropic/claude-sonnet-4-6', codex, AVAILABLE);
  assert.deepEqual([kept.model, kept.fellBack], ['anthropic/claude-sonnet-4-6', false]);
  assert.match(kept.note, /as the agent names it/);
  const missing = subagentTool.pickPiModel('anthropic/claude-nope', codex, AVAILABLE);
  assert.deepEqual([missing.model, missing.fellBack], ['openai-codex/gpt-5.6-sol', true], 'one that is not available is not passed on');
});

test('a Pi agent\'s thinking suffix survives the resolution', () => {
  const anthropic = { provider: 'anthropic', id: 'claude-opus-5' };
  assert.equal(subagentTool.pickPiModel('sonnet:high', anthropic, AVAILABLE).model, 'anthropic/claude-sonnet-5:high');
  assert.equal(subagentTool.pickPiModel('anthropic/claude-sonnet-4-6:LOW', { provider: 'openai-codex', id: 'x' }, AVAILABLE).model,
    'anthropic/claude-sonnet-4-6:low');
  assert.equal(subagentTool.pickPiModel('sonnet:high', { provider: 'openai-codex', id: 'gpt-5.6-sol' }, AVAILABLE).model,
    'openai-codex/gpt-5.6-sol', 'a fallback runs on the session\'s model with the session\'s thinking level');
});

test('the section: the question for one of Pi\'s own agents names the model that will run and why', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-641-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const own = path.join(root, 'pi-agents');
  writeAgent(own, 'son.md', { name: 'son', description: 'x', tools: 'read', model: 'sonnet' });
  writeAgent(own, 'plain.md', { name: 'plain', description: 'x', tools: 'read' });
  const { describe } = runSection({ piAgents: own, sources: [] });
  const ctx = (provider, id) => ({ model: { provider, id }, modelRegistry: { getAvailable: () => AVAILABLE } });
  assert.match(describe(root, 'son', ctx('openai-codex', 'gpt-5.6-sol')).text, /model: sonnet is not available from openai-codex; uses the session's model openai-codex\/gpt-5\.6-sol/);
  assert.match(describe(root, 'son', ctx('anthropic', 'claude-opus-5')).text, /model: sonnet resolved to anthropic\/claude-sonnet-5/);
  assert.match(describe(root, 'plain', ctx('openai-codex', 'gpt-5.6-sol')).text, /model: the session's\./, 'an agent naming no model reads as before');
});
