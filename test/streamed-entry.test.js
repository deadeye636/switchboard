'use strict';
// #1000: the turn being streamed is drawn at its end only (src/renderer/session/streamed-entry.js). What has to hold is
// that the DOM is the one a full drawing gives, at every length the text can have on its way: both ways run here through
// the real `renderJsonlEntry`, with the marked and DOMPurify builds index.html loads, and their markup is compared
// character for character. The second half pins what a finished block keeps, by the identity of its nodes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
// Beside each package's entry file, wherever it is installed: a worktree uses the main checkout's.
const library = (name, file) => fs.readFileSync(path.join(path.dirname(require.resolve(name)), file), 'utf8');

function setup() {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { runScripts: 'outside-only' });
  const w = dom.window;
  w.api = new Proxy({}, { get: () => () => {} });
  const ctx = dom.getInternalVMContext();
  vm.runInContext(library('dompurify', 'purify.min.js'), ctx);
  vm.runInContext(library('marked', 'marked.umd.js'), ctx);
  vm.runInContext(read('src/shared/partial-args.js'), ctx);
  vm.runInContext(read('src/renderer/session/subagent-live.js'), ctx);
  vm.runInContext(`
    function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }
    var __sanitized = [];
    var __lexed = [];
    window.marked = { ...window.marked };
    { const lexer = window.marked.lexer; window.marked.lexer = (src) => { __lexed.push(src); return lexer(src); }; }
    { const sanitize = DOMPurify.sanitize; DOMPurify.sanitize = (html, ...rest) => { __sanitized.push([html, rest.length]); return sanitize.call(DOMPurify, html, ...rest); }; }
  `, ctx);
  vm.runInContext(read('src/renderer/jsonl/jsonl-viewer.js'), ctx);
  vm.runInContext(read('src/renderer/session/streamed-entry.js'), ctx);
  const host = w.document.getElementById('host');
  const drawContext = { host };
  const streamed = ctx.createStreamedEntry(host, drawContext);
  const full = (entry) => {
    const el = entry && ctx.renderJsonlEntry(entry, new w.Map(), drawContext);
    if (el) el.classList.add('conversation-streaming');
    return el ? el.outerHTML : '';
  };
  return { w, ctx, host, streamed, full, sanitized: ctx.__sanitized, lexed: ctx.__lexed };
}
const h = setup();
const F = '```';
const ofContent = (content, more) => ({ type: 'assistant', message: { role: 'assistant', content }, ...more });
const ofText = (text) => ofContent([{ type: 'text', text }]);

// Draws both ways at every state and names the first one that differs.
function compare(states, what) {
  h.streamed.draw(null);
  for (const entry of states) {
    h.streamed.draw(entry);
    const want = h.full(entry);
    if (h.host.innerHTML !== want) assert.equal(h.host.innerHTML, want, `${what}: ${JSON.stringify(entry).slice(-160)}`);
  }
}
const grown = (text, step = 1) => {
  const states = [];
  for (let i = step; i < text.length + step; i += step) states.push(text.slice(0, i));
  return states;
};

const TEXTS = {
  'open code fences': `Intro\n\n${F}js\nconst a = 1;\n\n\nif (a<b) { x = "<div>"; }\n${F}\n\nafter\n\n~~~~md\n${F}\ninner\n${F}\n\n# no heading\n~~~~\ntext at once\n${F}\nnever closed\n\n- no list`,
  'nested lists, loose and tight': `# T\n\n- a\n- b\n\n- c loose\n\n  para in c\n\n      code in c\n- d\n  1. x\n  2. y\n\n     ${F}sh\n     ls\n     ${F}\n  3. z\n\ntext after\n\n1. one\n\n2. two\n\n\n* new list\n+ other list\n- [ ] open\n- [x] done\nlazy\n\nend`,
  tables: `Before\n\n| a | b |\n|---|:-:|\n| 1 | \`x|y\` |\n| 2 | **z** |\n\nafter\n| c | d |\n|--|--|\n| 3 | 4 |\ntail\n\nno | table\nhere | either\n\nend`,
  headings: `Title\n===\n\npara one\nline two\n---\n\n## Two ##\ntext\n### Three\n- item\n---\n***\n\nlast\n-\n\nend`,
  quotes: `> quote\n> more\nlazy\n\n> second\n> - list in it\n>\n> ${F}\n> code\n> ${F}\n\n>no space\n\nend`,
  'indented code': `Text\n\n    four spaces\n\n    more of it\n\nText\n    not code\n\n\tone tab\n\nend`,
  'links defined later': `See [the doc][d] and [d].\n\nMore text.\n\n- item [d]\n\nThird [x][nope].\n\n[d]: https://example.com "T"\n\nend [d]\n\n> [q]: https://example.org\n\nlast [q]\n\n[w]: not a definition`,
  html: `Use <b>bold</b> and <my-tag attr="1">\n\nplain\n\nwide <span\n\nclass="x">line\n\n> quote\n\nafter it\n\n<!-- a comment -->\n\n<div class="open"\n\ntext below\n\nmore <code\n\n\`C:\\_x\` b>\n\nend`,
  'a block tag closed far below': `para\n<div a\n\nfoo\n\nbar\n\nbaz>\n\nend`,
  // Found with random texts: whether a paragraph ends before `1.` hangs on the dash two blocks further down.
  'a block whose end hangs on lines further down': `d\n1. \n-[ ]\n\nend`,
  'white space after a comment': `~\n<!-->\n\ttext\n\nend`,
  'windows paths': `path C:\\foo\\.bar\\_x and ~\\.claude\\skills\n\n\\_\\_init\\_\\_ a\\\\b\n\n\`C:\\a\\.b\`\n\n- %TEMP%\\_x\n- \\\\server\\_share\n\nend`,
  'line ends of two kinds': 'one\r\n\r\n- a\r\n- b\r\n\r\n    code\r\n\rtwo\r\n\r\nthree\r\n\r\nend',
  'emphasis over lines': `**bold\nstill** and *it*\n\n*open\n\nnew* one\n\nhttps://example.com/a_b_c www.example.com\n\n![img](https://example.com/x.png) [js](javascript:alert(1))\n\nend`,
};

for (const [name, text] of Object.entries(TEXTS)) {
  test(`the same DOM as a full drawing at every length: ${name}`, () => {
    for (const step of [1, 7]) compare(grown(text, step).map(ofText), name);
  });
}

test('the same DOM for texts put together from pieces that interfere with each other', () => {
  // A fixed seed: the same texts in every run.
  let seed = 1000;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const pieces = ['word ', 'a_b_ ', '**', '`', '\n', '\n', '\n\n', '\n\n', '- ', '  - ', '1. ', '> ', '# ', '---', '===', '    ', '\t', `${F}\n`, '~~~\n', '| a | b |\n|--|--|\n',
    '| c |', '<b>', '<div ', '<!-- ', '-->', '>', '[r]', '[r]: https://example.com\n', 'C:\\_a\\.b ', '\\', '* ', '<br/>', '&amp;', '[x](y)'];
  for (let round = 0; round < 25; round++) {
    let text = '';
    for (let i = 0; i < 30; i++) text += pieces[next(pieces.length)];
    compare(grown(text, 1 + next(6)).map(ofText), `round ${round}`);
  }
});

test('the same DOM with several content blocks, one growing beside the other, going and coming', () => {
  const long = 'First.\n\n- a\n- b\n\nSecond.\n\nThird.';
  const states = [ofContent([])];
  for (const t of grown('Let me **think**\n\nabout it', 5)) states.push(ofContent([{ type: 'thinking', thinking: t }]));
  for (const t of grown(long, 4)) states.push(ofContent([{ type: 'thinking', thinking: 'thought' }, { type: 'text', text: t }]));
  for (const t of grown(long, 9)) states.push(ofContent([{ type: 'thinking', thinking: 'thought' }, { type: 'text', text: long }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: t } }, { type: 'text', text: t }]));
  // The first is finished and leaves, so the others move up a place.
  states.push(ofContent([{ type: 'text', text: long }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]));
  states.push(ofContent([{ type: 'text', text: '   ' }, { type: 'text', text: 'x' }]), ofContent([{ type: 'text', text: 'now' }, { type: 'text', text: 'x' }]));
  states.push(ofContent([]), ofText(long));
  compare(states, 'several blocks');
  compare(states.map((s) => ({ ...s, type: 'message' })), 'the other entry shape');
});

test('what is not plain text is drawn whole: an image path, a shell line, a text as one string', () => {
  const image = '[Image: source: /tmp/a.png]';
  compare([...grown(`${image} and more`, 3).map(ofText), ofText(image), ofText('text')], 'image');
  compare(grown('Before\n\n<bash-input>ls</bash-input><bash-stdout>a</bash-stdout>', 4).map(ofText), 'shell line');
  compare([ofContent('one string'), ofText('text'), { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'mine' }] } }], 'string');
});

test('a changed start is drawn from the start', () => {
  compare([ofText('One.\n\nTwo.\n\nThree.\n\nFour.'), ofText('Another.\n\nTwo.\n\nThree.\n\nFour.'), ofText('One.')], 'changed start');
  // The same first block, and a text that does not go on from the last one: the block belongs to a longer list now.
  compare([ofText('1. Read the file\n\nNow the change.\n\nThen the test.'), ofText('1. Read the file\n\n   It holds the setting.\n\n2. Change it')], 'same first block');
});

const texted = (host) => host.querySelector('.jsonl-text');
const LONG = `First paragraph.\n\n${F}\nwide\n${F}\n\nSecond.\n\nThird.`;

test('finished blocks keep their nodes, and with them a selection and the scroll of a code block', () => {
  h.streamed.draw(null);
  h.streamed.draw(ofText(LONG));
  const before = [...texted(h.host).children];
  const pre = h.host.querySelector('pre');
  pre.scrollLeft = 200;
  const range = h.w.document.createRange();
  range.selectNodeContents(before[0]);
  h.w.getSelection().removeAllRanges();
  h.w.getSelection().addRange(range);
  h.sanitized.length = 0;
  for (const more of [' more', ' more\n\nFourth.', ' more\n\nFourth.\n\n- a list']) h.streamed.draw(ofText(LONG + more));
  const after = [...texted(h.host).children];
  // Paragraph, the bar above the code, the code, the second paragraph; the third was still growing.
  for (let i = 0; i < 4; i++) assert.equal(after[i], before[i], `block ${i}`);
  assert.equal(h.host.querySelector('pre').scrollLeft, 200);
  assert.equal(h.w.getSelection().toString(), 'First paragraph.');
  assert.ok(h.sanitized.length > 0 && h.sanitized.every(([html]) => !/First|wide|Second/.test(html)), 'and are not built again');
});

test('only the end of a long text is read again', () => {
  h.streamed.draw(null);
  let text = '';
  for (let i = 0; i < 50; i++) {
    text += `Paragraph ${i} with some words.\n\n- one\n- two\n\n`;
    h.streamed.draw(ofText(text));
  }
  h.lexed.length = 0;
  h.streamed.draw(ofText(`${text}more`));
  assert.equal(h.lexed.length, 1);
  assert.ok(h.lexed[0].length < 100, `${h.lexed[0].length} of ${text.length} characters`);
});

test('a thinking block the reader opened stays open while the text beside it grows', () => {
  h.streamed.draw(null);
  const thinking = { type: 'thinking', thinking: 'a thought' };
  h.streamed.draw(ofContent([thinking, { type: 'text', text: 'a' }]));
  h.host.querySelector('.jsonl-thinking .jsonl-toggle').click();
  h.streamed.draw(ofContent([{ ...thinking }, { type: 'text', text: 'ab' }]));
  assert.equal(h.host.querySelector('.jsonl-thinking .jsonl-tool-body').style.display, '');
});

test('a full drawing after forget(), a changed maintenance mark, an emptied host, and a new link definition', () => {
  const paragraph = () => texted(h.host).firstElementChild;
  const redrawn = (act, entry) => {
    h.streamed.draw(null);
    h.streamed.draw(ofText(LONG));
    const was = paragraph();
    act();
    h.streamed.draw(entry);
    assert.notEqual(paragraph(), was);
    assert.equal(h.host.innerHTML, h.full(entry));
  };
  redrawn(() => h.streamed.forget(), ofText(LONG));
  redrawn(() => {}, { ...ofText(LONG), maintenance: true });
  redrawn(() => h.host.replaceChildren(), ofText(LONG));
  h.streamed.draw(null);
  h.streamed.draw(ofText('See [d].\n\nTwo.\n\nThree.\n\nFour.'));
  h.streamed.draw(ofText('See [d].\n\nTwo.\n\nThree.\n\nFour.\n\n[d]: https://example.com'));
  assert.equal(paragraph().querySelector('a').getAttribute('href'), 'https://example.com');
});

test('everything drawn went through DOMPurify with the options of a full drawing', () => {
  const nasty = 'a [x](javascript:alert(1)) b\n\n<img src=x onerror=alert(1)\n\n![y](data:text/html,x)\n\n<!-- <img src=x onerror=alert(1)> --><svg:script>x</svg:script>\n\nend';
  for (const step of [1, 5]) compare(grown(nasty, step).map(ofText), 'nasty');
  assert.equal(h.host.querySelector('script, [onerror], a[href^="javascript"]'), null);
  assert.ok(h.sanitized.every(([, options]) => options === 0));
});
