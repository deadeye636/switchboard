// Measure which items Codex' app-server gives for an agent it starts, for web calls and for a generated picture (#932), live
// and after a resume in another process, and what the app draws of each. The model is a stand-in on this machine that calls
// the tools, so it needs no account and costs nothing.
//
// Usage: node scripts/measure-codex-agent-items.js
//
// Prints the kinds and states only. A picture needs Codex' own service: the stand-in's one came to nothing on 0.179.0, and a
// version that prints an `imageGeneration` here is one to read again. The last measurement is in `docs/backend-formats.md`
// (Codex, "Agents, web calls, generated pictures").
'use strict';

const { withStandIn, oneTurn, resumedItems, said } = require('./codex-stand-in');
const items = require('../src/backends/codex-native/items');

const PROMPT = 'measure the agent items';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const agentTool = (name, args, id) => ({ type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, namespace: 'collaboration', name, arguments: JSON.stringify(args) });
const web = (id, action) => ({ type: 'web_search_call', id, status: 'completed', action });
const STEPS = [
  [web('w1', { type: 'search', query: 'q', queries: ['q'] }), web('w2', { type: 'open_page', url: 'https://example.org/a' }), web('w3', { type: 'find_in_page', url: 'https://example.org/a', pattern: 'b' }),
    { type: 'image_generation_call', id: 'g1', status: 'completed', revised_prompt: 'a dot', result: PNG }, agentTool('spawn_agent', { task_name: 'helper', message: 'say hello' }, 1)],
  [agentTool('wait_agent', { timeout_ms: 10000 }, 2)],
];

const facts = ({ type, kind, tool, status, agentPath, action, results }) => Object.entries({ kind, tool, status, agentPath, action: action && action.type, results }).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).reduce((s, f) => `${s} ${f}`, type);
const drawn = (item) => items.entriesOf(item).map((e) => e.label || e.message.content.map((b) => b.name || b.text || b.type).join('+')).join(' | ') || 'nothing';

async function main() {
  let step = 0;
  // The agent asks the same stand-in; its requests do not hold this prompt.
  const answer = (body) => (JSON.stringify(body.input).includes(PROMPT) ? STEPS[step++] : [said('hello')]);
  await withStandIn(answer, async ({ work, open }) => {
    let codex = await open();
    console.log(`Codex ${codex.version}`);
    const threadId = await oneTurn(codex, work, [{ type: 'text', text: PROMPT }]);
    console.log('live, as finished');
    for (const m of codex.seen) if (m.method === 'item/completed' && m.params.threadId === threadId) console.log(`  ${facts(m.params.item)} -> ${drawn(m.params.item)}`);
    await codex.stop();

    codex = await open();
    console.log('listed after a resume');
    for (const l of await resumedItems(codex, work, threadId)) console.log(`  ${facts(l.item)} -> ${drawn(l.item)}`);
  });
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
