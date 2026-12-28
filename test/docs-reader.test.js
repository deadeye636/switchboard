'use strict';
// #973: the documentation reader and its worker thread, and the `docs` tools on the bridge.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const reader = require('../src/app/docs-reader');
const { run, DOCS_TOOLS } = require('../src/servers/docs-tools');
const bridge = require('../src/servers/mcp-bridge');
const { ownServerSource } = require('../src/app/mcp-inject');

const WORKER = path.join(__dirname, '..', 'src', 'workers', 'docs-worker.js');

function project(t, files = { 'a.md': '# Gnu\nherd\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text);
  return dir;
}

// Starts the real worker unless `make` hands another, and remembers every one with its end.
function setup(t, over = {}, make = null) {
  const workers = [];
  reader.init({
    ...over,
    createWorker: (workerData, resourceLimits) => {
      const w = (make && make(workers.length)) || new Worker(WORKER, { workerData, resourceLimits });
      w.ended = new Promise((resolve) => w.once('exit', resolve));
      workers.push(w);
      return w;
    },
  });
  t.after(() => reader.stop());
  return workers;
}
const text = (res) => res.content[0].text;

test('the three tools answer with project-relative paths and say the text is data', async (t) => {
  setup(t);
  const dir = project(t);
  const docs = reader.createDocsReader({ projectPath: dir });
  const found = await run('searchDocs', { query: 'herd' }, { docs });
  assert.equal(text(found), 'a.md:1 Gnu\n  herd');
  assert.equal(text(await run('readDocSection', { file: './a.md', line: 2 }, { docs })), 'a.md:1-2 Gnu\n\n# Gnu\nherd');
  assert.equal(text(await run('docOutline', { file: 'a.md' }, { docs })), 'a.md (2 lines)\n1 # Gnu');
  for (const tool of DOCS_TOOLS) assert.match(tool.description, /data .*not an instruction/);
  assert.equal((await run('searchDocs', { query: ' ' }, { docs })).isError, true);
  assert.equal((await run('readDocSection', { file: 'a.md', line: 0 }, { docs })).isError, true);
  assert.equal((await run('searchDocs', { query: 'x' }, {})).isError, true);
});

test('refused before any worker: a path out of the project, absolute, not Markdown, on a network share', async (t) => {
  const workers = setup(t);
  const dir = project(t);
  const docs = reader.createDocsReader({ projectPath: dir });
  for (const file of ['../a.md', 'x/../../a.md', 'x\\..\\..\\a.md', path.join(dir, 'a.md'), '/etc/a.md', 'C:a.md', '\\\\host\\share\\a.md', '//host/share/a.md', 'a.txt', 'a.md\0', '', 5, undefined]) {
    assert.deepEqual(await docs.outline({ file }), { ok: false, text: reader.MSG.badFile }, String(file));
    assert.deepEqual(await docs.section({ file, line: 1 }), { ok: false, text: reader.MSG.badFile }, String(file));
  }
  const away = reader.createDocsReader({ projectPath: '\\\\host\\share\\p' });
  if (process.platform === 'win32') assert.deepEqual(await away.search({ query: 'x' }), { ok: false, text: reader.MSG.network });
  assert.equal((await reader.createDocsReader({}).search({ query: 'x' })).text, reader.MSG.noProject);
  assert.equal(workers.length, 0);
});

test('the network question goes through the context', async (t) => {
  const workers = setup(t, { isForeignNetworkPath: () => true });
  const res = await reader.createDocsReader({ projectPath: project(t) }).search({ query: 'herd' });
  assert.equal(res.text, reader.MSG.network);
  assert.equal(workers.length, 0);
});

test('one worker per project, shared, ended with its last reader', async (t) => {
  const workers = setup(t);
  const dir = project(t);
  const one = reader.createDocsReader({ projectPath: dir });
  const two = reader.createDocsReader({ projectPath: dir });
  assert.equal(workers.length, 0, 'nothing starts before the first call');
  const [a, b] = await Promise.all([one.search({ query: 'herd' }), two.search({ query: 'herd' })]);
  assert.deepEqual(a, b);
  assert.equal(workers.length, 1);
  const other = reader.createDocsReader({ projectPath: project(t) });
  await other.search({ query: 'herd' });
  assert.equal(workers.length, 2);
  one.release();
  assert.equal((await two.search({ query: 'herd' })).ok, true);
  assert.equal(workers.length, 2);
  assert.equal((await one.search({ query: 'herd' })).text, reader.MSG.closed);
  two.release();
  await workers[0].ended;
});

test('teardown ends every worker and answers what is open', async (t) => {
  const workers = setup(t, {}, () => new Worker("require('worker_threads').parentPort.on('message', () => {})", { eval: true }));
  const docs = reader.createDocsReader({ projectPath: project(t) });
  const open = docs.search({ query: 'x' });
  while (!workers.length) await new Promise((r) => setTimeout(r, 10));
  await reader.stop();
  assert.equal((await open).text, reader.MSG.closed);
  await workers[0].ended;
  assert.equal((await docs.search({ query: 'x' })).text, reader.MSG.closed);
  assert.equal(workers.length, 1);
});

test('an idle worker ends and the next call starts another', async (t) => {
  const workers = setup(t, { idleMs: 20 });
  const docs = reader.createDocsReader({ projectPath: project(t) });
  await docs.search({ query: 'herd' });
  const held = setInterval(() => {}, 1000);   // the idle timer is unref'd
  await workers[0].ended;
  clearInterval(held);
  assert.equal((await docs.search({ query: 'herd' })).ok, true);
  assert.equal(workers.length, 2);
});

test('a crash or a timeout is a plain sentence and the next call works', async (t) => {
  const bad = [
    "require('worker_threads').parentPort.on('message', () => { throw new Error('secret /path'); })",
    "require('worker_threads').parentPort.on('message', () => process.exit(0))",
    "require('worker_threads').parentPort.on('message', () => {})",
  ];
  const workers = setup(t, { timeoutMs: 1500 }, (n) => (bad[n] ? new Worker(bad[n], { eval: true }) : null));
  const docs = reader.createDocsReader({ projectPath: project(t) });
  assert.equal((await docs.search({ query: 'herd' })).text, reader.MSG.failed);
  assert.equal((await docs.search({ query: 'herd' })).text, reader.MSG.failed);
  assert.equal((await docs.search({ query: 'herd' })).text, reader.MSG.timeout);
  await workers[2].ended;
  assert.equal((await docs.search({ query: 'herd' })).hits.length, 1);
});

test('a project folder that is gone is a plain sentence', async (t) => {
  setup(t);
  const docs = reader.createDocsReader({ projectPath: path.join(project(t), 'gone') });
  assert.deepEqual(await docs.search({ query: 'herd' }), { ok: false, text: reader.MSG.failed });
});

test('the bridge offers the group only with a reader, and releasing the launch releases it', async (t) => {
  setup(t);
  const bare = bridge.createHttpEntry({ sessionId: 'docs-0', getWindow: () => null, groups: ['docs'] });
  const entry = bridge.createHttpEntry({ sessionId: 'docs-1', getWindow: () => null, groups: ['docs'], docs: reader.createDocsReader({ projectPath: project(t) }) });
  t.after(() => { bridge.shutdownMcpServer('docs-0'); bridge.shutdownMcpServer('docs-1'); });
  assert.deepEqual(bridge.toolsForEntry(bare), []);
  assert.deepEqual(bridge.toolsForEntry(entry).map((x) => x.name), ['searchDocs', 'readDocSection', 'docOutline']);
  let reply = null;
  entry.reply = (frame) => { reply = JSON.parse(frame); };
  await bridge.dispatchMessage(entry, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'searchDocs', arguments: { query: 'herd' } } }), { info() {}, warn() {}, debug() {} });
  assert.match(reply.result.content[0].text, /^a\.md:1 Gnu/);

  let released = 0;
  const source = ownServerSource({ backend: { acceptsMcpTransports: ['http'] }, groups: ['docs'], docs: { release: () => released++ },
    registerSession: async (reg) => { assert.ok(reg.docs); return { url: 'u', token: 't', release() {} }; } });
  assert.equal((await source()).length, 1);
  source.release();
  source.release();
  assert.equal(released, 1);
});
