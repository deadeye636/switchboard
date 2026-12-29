'use strict';
// A stand-in for a runtime that speaks JSON-RPC and refuses everything before its handshake (#734). Nothing here is any
// real CLI's format; the protocol half that speaks it lives in `test/agent-rpc-bootstrap.test.js`. Methods:
//
//   hello           the handshake's first half, `open` its second: answers `{ thread }`
//   send            answers, then plays the turn: the user's entry, the reply, `turn/ended`
//   page            one page of the conversation, `{ items, next }`
//   silence         never answered
//   log             every line received so far, in order, the answers to its own requests included
//
// Environment:
//   FAKE_HELLO_MS   how long `hello` takes to answer
//   FAKE_REFUSE=1   `hello` is refused
//   FAKE_SILENT=1   `hello` is never answered
//   FAKE_DIE=1      `hello` ends the process
const received = [];
const items = [];
let opened = false;
let n = 0;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const add = (role, text) => {
  const item = { uuid: `i${++n}`, type: role, message: { role, content: [{ type: 'text', text }] } };
  items.push(item);
  return item;
};
for (let i = 1; i <= 3; i++) add('user', `old ${i}`);

function handle(msg) {
  received.push(msg);
  if (msg.method === undefined) return; // an answer to a request of ours: kept in the log
  const answer = (result) => emit({ id: msg.id, result });
  const refuse = (message) => emit({ id: msg.id, error: { code: -32600, message } });
  const params = msg.params || {};
  if (msg.method === 'hello') {
    if (process.env.FAKE_SILENT === '1') return;
    if (process.env.FAKE_DIE === '1') process.exit(3);
    if (process.env.FAKE_REFUSE === '1') { refuse('too old'); return; }
    setTimeout(() => answer({}), Number(process.env.FAKE_HELLO_MS) || 0);
    return;
  }
  if (msg.method === 'silence') return;
  if (msg.method === 'open') { opened = true; answer({ thread: 'thread-1' }); return; }
  if (!opened) { refuse('not initialised'); return; }
  if (msg.method === 'log') { answer({ received }); return; }
  if (msg.method === 'page') {
    const from = params.from || 0;
    const page = items.slice(from, from + 2);
    // An entry that arrives while the pages are read, before this page's answer and after the page was taken.
    if (params.during && from === 0) emit({ method: 'item', params: { item: add('assistant', 'live, in a later page') } });
    if (params.during && from + 2 >= items.length) {
      emit({ method: 'item', params: { item: { uuid: 'late', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'live, in no page' }] } } } });
    }
    answer({ items: page, next: from + 2 < items.length ? from + 2 : null });
    return;
  }
  if (msg.method === 'send') {
    answer({});
    emit({ method: 'turn/started' });
    emit({ method: 'item', params: { item: add('user', params.text) } });
    if (params.text === 'ask something odd') emit({ id: msg.id, method: 'server/odd', params: {} });
    emit({ method: 'item', params: { item: add('assistant', `on ${params.thread}: ${params.text}`) } });
    emit({ method: 'turn/ended' });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); } catch { /* not a line of ours */ }
  }
});
process.stdin.on('end', () => process.exit(0));
