// Measure what Codex' app-server gives for the pictures of a prompt when a thread is resumed (#928): since 0.178 a history
// list can leave them out and name them by a reference instead. A real app-server runs in a throwaway CODEX_HOME against a
// stand-in for the model on this machine, so it needs no account and costs nothing: one turn with two pictures, the
// process ends, a second one resumes the thread and lists its items, first as the app asks and then with `deferImages`.
//
// Usage: node scripts/measure-codex-resume-images.js
//
// Prints for both lists what each part of the prompt was and what the app draws of it. The temporary folder is removed. The
// last measurement is in `docs/backend-formats.md` (Codex, "Pictures after a resume").
'use strict';

const crypto = require('crypto');
const { withStandIn, oneTurn, resumedItems } = require('./codex-stand-in');
const items = require('../src/backends/codex-native/items');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
// The same picture with bytes behind its end, which a PNG reader ignores: a large one without a file of its own.
const LARGE = Buffer.concat([Buffer.from(PNG, 'base64'), crypto.randomBytes(400000)]).toString('base64');

const raw = (part) => (part.type !== 'image' ? part.type : part.url ? `image, ${part.url.length} characters` : `image, no url, ${Object.keys(part).filter((k) => part[k] && k !== 'type').join('+')}`);
const drawn = (block) => (block.type === 'image' ? `picture, ${block.source.data.length} characters` : `text "${block.text}"`);

async function main() {
  await withStandIn(() => null, async ({ work, open }) => {
    let codex = await open();
    console.log(`Codex ${codex.version}`);
    const threadId = await oneTurn(codex, work, [{ type: 'text', text: 'colour?' }, ...[PNG, LARGE].map((data) => ({ type: 'image', url: `data:image/png;base64,${data}` }))]);
    await codex.stop();

    codex = await open();
    for (const [label, extra] of [['as the app asks', {}], ['with deferImages', { deferImages: true }]]) {
      const line = (await resumedItems(codex, work, threadId, extra)).find((l) => l.item.type === 'userMessage');
      if (!line) throw new Error('the prompt is not listed');
      console.log(`${label}\n  listed: ${line.item.content.map(raw).join(' | ')}\n  drawn:  ${items.entriesOf(line.item, line)[0].message.content.map(drawn).join(' | ')}`);
    }
  });
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
