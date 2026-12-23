'use strict';
// #951 T3: the text of a session per turn, for the search index. First the accumulator on neutral messages, then the two parsers
// that report through it (Claude, Codex): whatever way a transcript arrives, applying the reports gives what one full read gives.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTurnText, createFullReadGate, MAX_TURN_CHARS, GATE_MAX } = require('../src/backends/turn-text');
const claude = require('../src/backends/claude/session-reader');
const codex = require('../src/backends/codex/parser');
const { withMemoryFile } = require('./helpers/memory-file');

const user = (text, extra) => ({ role: 'user', text, at: 'T', ...extra });
const agent = (text, tools) => ({ role: 'assistant', text, at: 'T', ...(tools ? { tools } : {}) });
const nothingNew = (from, through) => ({ from, base: through, through, turns: [] });
const feed = (acc, ...messages) => messages.forEach((m, i) => acc.add(m, i * 10));

// ── The accumulator ─────────────────────────────────────────────────────────────────────────────────────────────────

test('the first report is a full one: turns count from 1, keep their opening position and collapse tools', () => {
  const acc = createTurnText();
  assert.equal(acc.reported, false);
  feed(acc, user('one'), agent('a', ['Read', 'Read']), user('summary', { opens: false }), agent('', ['Edit']), user('two', { at: undefined }));
  assert.deepEqual(acc.report(50), {
    from: 0, base: 0, through: 50,
    turns: [
      { n: 1, position: 0, at: 'T', user: 'one', assistant: 'a\n\nsummary', tools: { Read: 2, Edit: 1 } },
      { n: 2, position: 40, at: null, user: 'two', assistant: '', tools: {} },
    ],
  });
  assert.equal(acc.reported, true);
});

test('turn 0 exists only if it holds text, and then keeps the position of its first line', () => {
  const tools = createTurnText();
  feed(tools, agent('', ['Read']), user('one'));
  assert.deepEqual(tools.report(9).turns.map((t) => t.n), [1]);
  const text = createTurnText();
  feed(text, agent('', ['Read']), agent('before'), user('one'));
  assert.deepEqual(text.report(9).turns.map((t) => [t.n, t.position, t.assistant, t.tools]), [[0, 0, 'before', { Read: 1 }], [1, 20, '', {}]]);
});

test('an empty session still gives a full report, and a turn 0 without text is no news', () => {
  const acc = createTurnText();
  assert.deepEqual(acc.report(7), { from: 0, base: 0, through: 7, turns: [] });
  acc.add(agent('', ['Read']), 7);
  assert.deepEqual(acc.report(8), nothingNew(1, 7));
  acc.add(agent('late'), 8);
  assert.deepEqual(acc.report(9), { from: 0, base: 7, through: 9, turns: [{ n: 0, position: 7, at: 'T', user: '', assistant: 'late', tools: { Read: 1 } }] });
});

test('a delta holds the turn that was open and the new ones, builds on the last report, and is empty when nothing came', () => {
  const acc = createTurnText();
  feed(acc, user('one'), user('two'));
  acc.report(100);
  assert.deepEqual(acc.report(100), nothingNew(3, 100));
  assert.deepEqual(acc.report(120), nothingNew(3, 100), 'bytes without a message are no news');
  acc.add(agent('answer'), 120);
  let r = acc.report(130);
  assert.deepEqual([r.from, r.base, r.through, r.turns.map((t) => [t.n, t.assistant])], [2, 100, 130, [[2, 'answer']]]);
  acc.add(user('three'), 130);
  acc.add(user('four'), 140);
  r = acc.report(150);
  assert.deepEqual([r.from, r.base, r.through, r.turns.map((t) => t.n)], [2, 130, 150, [2, 3, 4]]);
});

test('a copy goes its own way', () => {
  const acc = createTurnText();
  feed(acc, user('one'));
  acc.report(10);
  const copy = acc.clone();
  copy.add(agent('x', ['Read']), 10);
  assert.deepEqual(acc.report(20), nothingNew(2, 10));
  assert.equal(copy.report(20).turns[0].assistant, 'x');
});

test('a turn over the guard keeps its beginning, stops there and says so', () => {
  const acc = createTurnText();
  feed(acc, user('u'), agent('x'.repeat(MAX_TURN_CHARS - 4) + '\u{1F600}tail'), agent('later', ['Read']), user('next'));
  const [big, next] = acc.report(1).turns;
  assert.equal(big.truncated, true);
  assert.equal(big.assistant, 'x'.repeat(MAX_TURN_CHARS - 4), 'no half character');
  assert.deepEqual(big.tools, { Read: 1 });
  assert.equal('truncated' in next, false);
  const fits = createTurnText();
  feed(fits, user('u'), agent('x'.repeat(MAX_TURN_CHARS - 3)));
  const [t] = fits.report(1).turns;
  assert.equal(t.user.length + 2 + t.assistant.length, MAX_TURN_CHARS);
  assert.equal('truncated' in t, false);
});

test('the gate asks for one full read per missing row, and again once a row was there', () => {
  const gate = createFullReadGate();
  assert.deepEqual([gate.asDelta('f', false), gate.asDelta('f', false), gate.asDelta('g', false)], [false, true, false]);
  assert.equal(gate.asDelta('f', true), false);
  assert.equal(gate.asDelta('f', false), false);
  // Bounded like the parse memos: a file pushed out is read in full again.
  for (let i = 0; i < GATE_MAX; i++) gate.asDelta(`other-${i}`, false);
  assert.equal(gate.asDelta('f', false), false);
});

// ── The parsers ─────────────────────────────────────────────────────────────────────────────────────────────────────

const ts = (i) => new Date(Date.parse('2026-01-01T00:00:00Z') + i * 1000).toISOString();
const j = JSON.stringify;
const cl = (type, content, extra) => j({ type, timestamp: ts(1), message: { role: type, content }, ...extra });
const clAgent = (text, ...tools) => cl('assistant', [{ type: 'text', text }, ...tools.map((name) => ({ type: 'tool_use', id: 't', name, input: { file_path: 'SECRET-INPUT' } }))]);
const item = (payload) => j({ timestamp: ts(1), type: 'response_item', payload });
const cx = (role, text) => item({ type: 'message', role, content: [{ type: 'input_text', text }] });

// Every kind of line that decides something, multi-byte text, a line that is no JSON and one that is not UTF-8.
const RAW = Buffer.from([0xff, 0xfe, 0x7b, 0xc3, 0x28]);
const SAMPLES = {
  claude: [
    clAgent('voré', 'Read'),
    cl('user', 'erste Fräge 😀'),
    RAW,
    clAgent('Antwort', 'Edit', 'Edit'),
    cl('user', [{ type: 'tool_result', tool_use_id: 't', content: 'SECRET-OUTPUT' }]),
    '',
    cl('user', 'a summary', { isCompactSummary: true }),
    '7',
    cl('user', '[Request interrupted by user]'),
    cl('user', 'sidechain', { isSidechain: true }),
    cl('user', 'second'),
    '{"broken',
    cl('user', [{ type: 'image', source: {} }]),
    clAgent('文字'),
    cl('user', 'third'),
  ],
  codex: [
    j({ timestamp: ts(0), type: 'session_meta', payload: { id: 's-1', cwd: '/work/<project>' } }),
    cx('user', '# AGENTS.md instructions for x\n<INSTRUCTIONS>SECRET-INPUT</INSTRUCTIONS>'),
    cx('assistant', 'voré'),
    cx('user', 'erste Fräge 😀'),
    RAW,
    item({ type: 'function_call', name: 'shell', arguments: 'SECRET-INPUT' }),
    item({ type: 'function_call_output', output: 'SECRET-OUTPUT' }),
    '',
    cx('assistant', 'Antwort'),
    'null',
    cx('user', '<user_shell_command>\n<command>\nls -la\n</command>\n<result>\nExit code: 0\nSECRET-OUTPUT\n</result>\n</user_shell_command>'),
    '{"broken',
    cx('user', '<turn_aborted>\nstopped\n</turn_aborted>'),
    cx('assistant', '文字'),
    cx('user', 'third'),
  ],
};
const EXPECTED = {
  claude: [[0, 'voré', ''], [1, 'Antwort\n\na summary\n\n[Request interrupted by user]', 'erste Fräge 😀'], [2, '文字', 'second'], [3, '', 'third']],
  codex: [[0, 'voré', ''], [1, 'Antwort', 'erste Fräge 😀'], [2, '文字', 'ls -la'], [3, '', 'third']],
};
const bytesOf = (lines, eol = '\n') => Buffer.concat(lines.flatMap((l) => [Buffer.isBuffer(l) ? l : Buffer.from(l), Buffer.from(eol)]));

const file = path.join(os.tmpdir(), 'in-memory', 's-1.jsonl');
const PARSERS = {
  claude: {
    full: (opts = {}) => claude.readSessionFile(file, 'f', '/work/<project>', opts),
    read(prev, opts = {}) {
      const r = claude.readSessionFileIncremental(file, 'f', '/work/<project>', opts, prev);
      return { row: r && r.session, prev: r ? r.next : null };
    },
  },
  codex: {
    full: (opts = {}) => codex.parseSession({ kind: 'file', path: file }, opts),
    read(prev, opts = {}) {
      const r = codex.parseSessionIncremental({ kind: 'file', path: file }, opts, prev);
      return { row: r.row, prev: r.parseState };
    },
  },
};

const GAP = 'gap: a full read is due';
/** What a store does with a report (plan D3): a full one always applies, any other only on the `through` it builds on. */
function consume(stored, report) {
  if (report.from === 0 && report.base === 0) return { through: report.through, turns: report.turns };
  if (!stored || report.base !== stored.through) return GAP;
  if (!report.turns.length) assert.ok(report.through === report.base && stored.turns.every((t) => t.n < report.from), 'an empty report changes nothing');
  else assert.equal(report.turns[0].n, report.from);
  return { through: report.through, turns: [...stored.turns.filter((t) => t.n < report.from), ...report.turns] };
}

function apply(stored, report) {
  const next = consume(stored, report);
  assert.notEqual(next, GAP);
  return next;
}

/** Reads the transcript at each of these lengths and applies what comes. */
function grow({ read }, set, bytes, cuts) {
  let prev = null;
  let stored = null;
  for (const cut of [...cuts, bytes.length]) {
    set(bytes.subarray(0, cut));
    const r = read(prev);
    prev = r.prev;
    if (r.row) stored = apply(stored, r.row.searchTurns);
  }
  return stored;
}

for (const [id, parser] of Object.entries(PARSERS)) {
  const bytes = bytesOf(SAMPLES[id]);

  test(`${id}: a full read gives the turns, without tool text, each at the byte its opening line starts`, () => {
    withMemoryFile(file, (set) => {
      for (const b of [bytes, bytesOf(SAMPLES[id], '\r\n')]) {
        set(b);
        const report = parser.full().searchTurns;
        assert.deepEqual([report.from, report.base, report.through], [0, 0, b.length]);
        assert.deepEqual(report.turns.map((t) => [t.n, t.assistant, t.user]), EXPECTED[id]);
        assert.ok(!j(report).includes('SECRET'));
        for (const t of report.turns) {
          assert.ok(t.position === 0 || b[t.position - 1] === 0x0a, `turn ${t.n} starts a line`);
          const line = b.toString('utf8', t.position, b.indexOf(0x0a, t.position));
          assert.ok(line.includes(t.user || t.assistant), `turn ${t.n} is at its line`);
        }
        assert.deepEqual(parser.read(null).row.searchTurns, report, 'both full readers agree');
      }
    });
  });

  test(`${id}: any split gives the turns of one full read (every byte, every pair of line ends, line by line)`, () => {
    withMemoryFile(file, (set) => {
      for (const b of [bytes, bytesOf(SAMPLES[id], '\r\n')]) {
        set(b);
        const { turns } = parser.full().searchTurns;
        const ends = [];
        for (let i = b.indexOf(0x0a); i !== -1; i = b.indexOf(0x0a, i + 1)) ends.push(i + 1);
        for (let cut = 1; cut < b.length; cut++) assert.deepEqual(grow(parser, set, b, [cut]).turns, turns, `cut ${cut}`);
        for (const x of ends) for (const y of ends) if (x < y) assert.deepEqual(grow(parser, set, b, [x, y]).turns, turns, `cuts ${x}, ${y}`);
        assert.deepEqual(grow(parser, set, b, ends).turns, turns);
        assert.deepEqual(grow(parser, set, b, Array.from(b, (_, i) => i)).turns, turns, 'byte by byte');
      }
    });
  });

  test(`${id}: a half-written last line is not counted, and one that lacks only its line feed waits too`, () => {
    withMemoryFile(file, (set) => {
      const last = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
      for (const cut of [last + 20, bytes.length - 1]) {
        set(bytes.subarray(0, cut));
        for (const row of [parser.full(), parser.read(null).row]) {
          assert.equal(row.searchTurns.through, last);
          assert.deepEqual(row.searchTurns.turns.map((t) => t.n), [0, 1, 2]);
        }
      }
    });
  });

  test(`${id}: an append sends the open turn and what follows, an unchanged file an empty report`, () => {
    withMemoryFile(file, (set) => {
      const last = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
      set(bytes.subarray(0, last));
      const first = parser.read(null);
      set(bytes);
      const second = parser.read(first.prev);
      const report = second.row.searchTurns;
      assert.deepEqual([report.from, report.base, report.through, report.turns.map((t) => t.n)], [2, last, bytes.length, [2, 3]]);
      assert.deepEqual(parser.read(second.prev).row.searchTurns, nothingNew(4, bytes.length));
    });
  });

  test(`${id}: a dropped report and an older one applied late both show on the next row, though no turn was added`, () => {
    withMemoryFile(file, (set) => {
      const last = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
      const quiet = Buffer.concat([bytes, bytesOf(['7'])]);   // the file grows by a line that is no message
      for (const next of [bytes, quiet]) {
        set(bytes.subarray(0, last));
        const older = parser.full().searchTurns;   // what a cold scan read, and hands over late
        const first = parser.read(null);
        const stored = apply(null, first.row.searchTurns);
        set(bytes);
        const second = parser.read(first.prev);
        const current = apply(stored, second.row.searchTurns);
        set(next);
        const third = parser.read(second.prev);
        assert.deepEqual(apply(current, third.row.searchTurns), current, 'nothing lost: no gap');
        assert.equal(consume(stored, third.row.searchTurns), GAP, 'the second report was dropped');
        assert.equal(consume(apply(current, older), third.row.searchTurns), GAP, 'the older scan came last');
        assert.equal(consume(null, third.row.searchTurns), GAP, 'no stored session');
        const healed = apply(stored, parser.read(third.prev, { forceChanges: true }).row.searchTurns);
        assert.deepEqual(healed.turns, current.turns);
      }
    });
  });

  test(`${id}: a session whose first report holds no turn starts from there`, () => {
    withMemoryFile(file, (set) => {
      // A row, but no message of the conversation: only its head, then the first prompt.
      const head = id === 'claude' ? [cl('user', '<command-name>/clear</command-name>', { isMeta: true })] : [SAMPLES.codex[0], cx('developer', 'x')];
      const steps = [head, [...head, '7'], [...head, '7', id === 'claude' ? cl('user', 'go') : cx('user', 'go')]];
      let prev = null;
      let stored = null;
      const seen = steps.map((lines) => {
        set(bytesOf(lines));
        const r = parser.read(prev);
        prev = r.prev;
        stored = apply(stored, r.row.searchTurns);
        return [r.row.searchTurns.from, r.row.searchTurns.base, stored.turns.length];
      });
      const n = bytesOf(head).length;
      assert.deepEqual(seen, [[0, 0, 0], [1, n, 0], [1, n, 1]]);
      // No complete line at all: a reader that makes a row of it reports nothing read.
      const partial = bytesOf([...head]).subarray(0, -1);
      set(id === 'claude' ? partial : Buffer.alloc(0));
      const row = parser.full();
      if (row) assert.deepEqual(row.searchTurns, { from: 0, base: 0, through: 0, turns: [] });
    });
  });

  test(`${id}: a rewritten and a shrunk file are reported in full`, () => {
    withMemoryFile(file, (set) => {
      set(bytes);
      const shorter = bytesOf(SAMPLES[id].slice(0, -4));
      const rewritten = Buffer.concat([bytesOf(SAMPLES[id].slice(0, -1)), bytesOf([SAMPLES[id].at(-1).replace('third', 'other')])]);
      for (const next of [shorter, rewritten]) {
        set(bytes);
        const { prev } = parser.read(null);
        set(next);
        const got = parser.read(prev).row.searchTurns;
        assert.deepEqual(got, parser.full().searchTurns);
        assert.deepEqual([got.from, got.base], [0, 0]);
      }
    });
  });

  test(`${id}: a forced report is complete although the memo holds no closed turn, and turnsAsDelta spares the full read`, () => {
    withMemoryFile(file, (set) => {
      set(bytes);
      const full = parser.full().searchTurns;
      let { prev } = parser.read(null);
      const forced = parser.read(prev, { forceChanges: true });
      assert.deepEqual(forced.row.searchTurns, full);
      ({ prev } = forced);
      const spared = parser.read(prev, { forceChanges: true, turnsAsDelta: true });
      assert.deepEqual(spared.row.searchTurns, nothingNew(4, bytes.length));
      assert.ok(spared.row.changes, 'the changes aggregate is forced as before (#870)');
    });
  });
}

test('claude: a subagent transcript is read with its flag, in both readers and over an append', () => {
  const lines = [cl('user', 'the task', { isSidechain: true, agentId: 'a' }), cl('assistant', [{ type: 'text', text: 'done' }], { isSidechain: true }), cl('user', 'more', { isSidechain: true })];
  withMemoryFile(file, (set) => {
    const opts = { parentSessionId: 'p' };
    const bytes = bytesOf(lines);
    set(bytes);
    const full = PARSERS.claude.full(opts).searchTurns;
    assert.deepEqual(full.turns.map((t) => [t.n, t.user, t.assistant]), [[1, 'the task', 'done'], [2, 'more', '']]);
    set(bytesOf(lines.slice(0, 2)));
    const first = PARSERS.claude.read(null, opts);
    set(bytes);
    assert.deepEqual(apply(apply(null, first.row.searchTurns), PARSERS.claude.read(first.prev, opts).row.searchTurns).turns, full.turns);
  });
});

test('claude: a line of an odd shape costs no row', () => {
  withMemoryFile(file, (set) => {
    set(bytesOf([cl('user', 'hello'), j({ type: 'user' }), j({ type: 'assistant' }), j({ type: 'user', message: null }), j({ type: 'user', message: 'text' }), cl('user', [null, 1, { type: 'text' }]), cl('user', { text: 1 }), cl('assistant', [null, { type: 'tool_use' }]), '[]', '1']));
    assert.equal(PARSERS.claude.full().searchTurns.turns.length, 1);
  });
});

test('codex: an internal rollout collects nothing, and its first row, once there is one, is reported in full', () => {
  withMemoryFile(file, (set) => {
    set(bytesOf([j({ timestamp: ts(0), type: 'session_meta', payload: { id: 's', cwd: '/w', thread_source: 'guardian_review' } }), cx('user', 'x')]));
    const internal = PARSERS.codex.read(null, { forceChanges: true });
    assert.equal(internal.row, null);
    assert.deepEqual(internal.prev.state.turns.report(1).turns, []);
    // The header alone makes no row; what follows still starts from nothing.
    set(bytesOf(SAMPLES.codex.slice(0, 1)));
    const header = PARSERS.codex.read(null);
    assert.equal(header.row, null);
    set(bytesOf(SAMPLES.codex));
    assert.deepEqual(PARSERS.codex.read(header.prev).row.searchTurns, PARSERS.codex.full().searchTurns);
  });
});

test('codex: a state used twice gives the same report twice', () => {
  withMemoryFile(file, (set) => {
    const bytes = bytesOf(SAMPLES.codex);
    set(bytes.subarray(0, bytes.lastIndexOf(0x0a, bytes.length - 2) + 1));
    const { prev } = PARSERS.codex.read(null);
    set(bytes);
    const once = PARSERS.codex.read(prev).row.searchTurns;
    assert.deepEqual(once.turns.map((t) => t.n), [2, 3]);
    assert.deepEqual(PARSERS.codex.read(prev).row.searchTurns, once);
  });
});

test('claude: the descriptor hands a forced read on to its reader', () => {
  const descriptor = require('../src/backends/claude');
  withMemoryFile(file, (set) => {
    set(bytesOf(SAMPLES.claude));
    const read = (opts, prev) => descriptor.parseSessionIncremental({ kind: 'file', path: file, folder: 'f' }, { projectPath: '/work/<project>', ...opts }, prev);
    const { parseState } = read({}, null);
    assert.equal(read({ forceChanges: true, turnsAsDelta: true }, parseState).row.searchTurns.turns.length, 0);
    assert.equal(read({ forceChanges: true }, parseState).row.searchTurns.turns.length, 4);
  });
});

test('both scan loops: a lost row is read in full once, then only its news; a stored row ends that', () => {
  const { parseBackendSessions } = require('../src/backends/parse');
  const { parseClaudeFolder } = require('../src/backends/claude/folder-parse');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-text-'));
  try {
    for (const id of ['claude', 'codex']) {
      const real = path.join(dir, `${id}.jsonl`);
      const other = path.join(dir, 'projects');
      fs.mkdirSync(other, { recursive: true });
      const at = id === 'claude' ? path.join(other, 's-1.jsonl') : real;
      fs.writeFileSync(at, bytesOf(SAMPLES[id]));
      const version = (id === 'claude' ? claude : codex).PARSER_SCHEMA_VERSION;
      const scan = (parserVersion, { force = false, modified = 'x' } = {}) => {
        const row = parserVersion === undefined ? null : { sessionId: 's-1', modified, parserVersion };
        const reply = id === 'claude'
          ? parseClaudeFolder({ folder: 'f', folderPath: other, exists: true, projectPath: '/work/<project>', removed: false, cachedMap: new Map(), cachedByFilePath: new Map(row ? [[at, { dbId: 's-1', entry: row }]] : []), indexMtimeMs: 1 })
          : parseBackendSessions({ id, ...codex }, { handles: [{ kind: 'file', path: at }], cachedByFile: new Map(row ? [[at, row]] : []), cachedById: new Map(), force });
        return reply.sessions.length ? reply.sessions[0].searchTurns.turns.length : 'skipped';
      };
      assert.equal(scan(), 4, `${id}: first read`);
      assert.equal(scan(), 0, `${id}: no row yet, already read in full`);
      assert.equal(scan(version), 0, `${id}: stored`);
      assert.equal(scan(), 4, `${id}: the row was lost`);
      assert.equal(scan(), 0, `${id}: and is not taken again`);
      assert.equal(scan(version - 1), 4, `${id}: a row of an older parser`);
      scan();
      scan();
      assert.equal(scan(version, { modified: fs.statSync(at).mtime.toISOString() }), 'skipped', `${id}: stored and unchanged`);
      assert.equal(scan(), 0, `${id}: lost after a scan that skipped the file: an empty report, a gap for a store without the session`);
      if (id === 'codex') {
        assert.equal(scan(version, { force: true }), 4, 'a rebuild repairs');
        scan();
        assert.equal(scan(undefined, { force: true }), 4, 'and reads a file without a row in full, however often it was asked');
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('two files of one session id take turns at the stored row and are each read in full once', () => {
  const { parseBackendSessions } = require('../src/backends/parse');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-text-'));
  try {
    const files = ['a.jsonl', 'b.jsonl'].map((n) => path.join(dir, n));
    for (const f of files) fs.writeFileSync(f, bytesOf(SAMPLES.codex));
    let stored = null;   // one row per id, as in the cache: the last one written owns it
    const fullReads = [];
    for (let i = 0; i < 6; i++) {
      const { sessions } = parseBackendSessions({ id: 'codex', ...codex }, {
        handles: files.map((p) => ({ kind: 'file', path: p })), cachedByFile: new Map(stored ? [[stored.filePath, stored]] : []), cachedById: new Map(),
      });
      fullReads.push(sessions.filter((s) => s.searchTurns.turns.length).length);
      if (sessions.length) stored = sessions.at(-1);
    }
    assert.deepEqual(fullReads, [2, 0, 0, 0, 0, 0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
