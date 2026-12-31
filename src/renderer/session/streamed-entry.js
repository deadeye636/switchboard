// session/streamed-entry.js — draws the turn being streamed without building all of it again (#1000).
//
// Every state of a streamed turn carries the whole text so far, and drawing it from the start got slower with every
// line. Here only the end is drawn again: a finished Markdown block keeps its DOM nodes, and with them a selection in it
// and the sideways scroll of a code block; a thinking block that no longer changes stays as the reader left it. The result
// is the DOM `renderJsonlEntry` builds for the same entry, node for node — `test/streamed-entry.test.js` compares the two
// at every growth step, and the finished entry is still drawn by that function alone.
//
// Free globals, read at call time: renderJsonlEntry, protectMarkdownText, restoreMarkdownText, addCodeActions
// (jsonl/jsonl-viewer.js), window.marked and window.DOMPurify (their own <script> tags). Called by
// session/conversation-view.js.

/**
 * The text of one content block, drawn as `renderJsonlEntry` draws it: `el`, and `draw(text)` for each longer state.
 *
 * What is settled is not read again, so it must not depend on what follows. Text only grows at its end, which can turn
 * the last block into another kind or join it to the one before; so the last two blocks stay open. The settled part ends
 * at a blank line, because without one a block's end can hang on lines further down (`1.` without a text, under a
 * paragraph, is a list only while a line of dashes follows). Two things reach further still, and nothing is settled while
 * either is there: a link definition, which any block may refer to, and raw HTML, which can swallow what follows it and
 * is therefore drawn with the whole text as one piece. `settled` is the text after `protectMarkdownText`, because a `>`
 * far below can change how a `<` in an earlier block is read.
 */
function createStreamedText(ctx) {
  const el = document.createElement('div');
  el.className = 'jsonl-text';
  let last = '';
  let settled = '';
  let settledBlocks = 0;
  let blocks = [];   // [{ html, nodes }], one per Markdown block on screen
  const unsettle = () => { settled = ''; settledBlocks = 0; };
  const holdsHtml = (token) => {
    let found = false;
    if (token.raw.includes('<')) window.marked.walkTokens([token], (t) => { if (t.type === 'html') found = true; });
    return found;
  };

  function draw(text) {
    // The line ends as marked's lexer makes them, so the length of a token is its length here.
    const src = protectMarkdownText(text.trim().replace(/\r\n|\r/g, '\n'));
    // Settled is only what this text goes on from: another one can begin with the same block and read it differently.
    if (!src.startsWith(last)) unsettle();
    last = src;
    let tokens = window.marked.lexer(src.slice(settled.length));
    const hasLinks = Object.keys(tokens.links).length > 0;
    const hasHtml = tokens.some(holdsHtml);
    if ((hasLinks || hasHtml) && settled) {
      unsettle();
      tokens = window.marked.lexer(src);
    }
    const solid = tokens.filter((t) => t.type !== 'space');
    const pieces = hasHtml ? [solid] : solid.map((t) => [t]);
    const htmls = pieces.map((piece) => restoreMarkdownText(window.marked.parser(piece)));

    // The same HTML is the same DOM, so a block that came out as before stays, an open one too.
    let kept = 0;
    while (kept < htmls.length && blocks[settledBlocks + kept] && blocks[settledBlocks + kept].html === htmls[kept]) kept++;
    for (const block of blocks.splice(settledBlocks + kept)) for (const node of block.nodes) node.remove();
    for (const html of htmls.slice(kept)) {
      const holder = document.createElement('div');
      holder.innerHTML = window.DOMPurify.sanitize(html);
      addCodeActions(holder, ctx);
      const nodes = [...holder.childNodes];
      el.append(...nodes);
      blocks.push({ html, nodes });
    }

    if (hasLinks || hasHtml || solid.length < 3) return;
    for (let open = solid.length - 2; open > 0; open--) {
      const done = tokens.slice(0, tokens.indexOf(solid[open])).map((t) => t.raw).join('');
      if (!/\n[ \t]*\n$/.test(done)) continue;
      if (!src.startsWith(done, settled.length)) return;
      settled += done;
      settledBlocks += open;
      return;
    }
  }
  return { el, draw };
}

/**
 * The entry being streamed, drawn into `host`: `draw(entry)` for each state, null for none, and `forget()` to have the
 * next one drawn from the start. A content block is known by its place, its kind and what it holds.
 */
function createStreamedEntry(host, ctx) {
  let el = null;
  let slots = [];          // one per content block: { text } for a text (createStreamedText), else { key, nodes }
  let maintenance = false;
  const isText = (block) => block.type !== 'thinking' && typeof block.text === 'string' && !!block.text.trim();
  const nodesOf = (slot) => (slot.text ? [slot.text.el] : slot.nodes);
  function forget() { el = null; slots = []; }

  // What `renderJsonlEntry` reads across blocks (a shell line) or draws as something other than text (an image path) is
  // left to it as a whole, and so is everything when one of the two libraries is missing.
  function drawnInParts(entry) {
    const role = entry.role || (entry.message && entry.message.role);
    if (!(entry.type === 'assistant' || (entry.type === 'message' && role === 'assistant'))) return false;
    if (!entry.message || !Array.isArray(entry.message.content) || !window.marked || !window.DOMPurify) return false;
    return !entry.message.content.some((b) => isText(b) && (/^\s*\[Image:/.test(b.text) || /<bash-input>/.test(b.text)));
  }

  function draw(entry) {
    if (!entry || !drawnInParts(entry)) {
      forget();
      host.replaceChildren();
      const whole = entry && renderJsonlEntry(entry, new Map(), ctx);
      if (!whole) return;
      whole.classList.add('conversation-streaming');
      host.appendChild(whole);
      return;
    }
    if (el && (el.parentNode !== host || maintenance !== !!entry.maintenance)) forget();
    maintenance = !!entry.maintenance;
    if (!el) {
      el = document.createElement('div');
      el.className = 'jsonl-entry jsonl-assistant conversation-streaming';
    }
    const content = entry.message.content;
    for (const slot of slots.splice(content.length)) for (const node of nodesOf(slot)) node.remove();
    content.forEach((block, i) => {
      const old = slots[i];
      if (isText(block)) {
        if (old && old.text) { old.text.draw(block.text); return; }
        slots[i] = { text: createStreamedText(ctx) };
        slots[i].text.draw(block.text);
      } else {
        const key = JSON.stringify(block);
        if (old && old.key === key) return;
        const drawn = renderJsonlEntry({ ...entry, message: { ...entry.message, content: [block] } }, new Map(), ctx);
        slots[i] = { key, nodes: drawn ? [...drawn.childNodes] : [] };
      }
      if (old) for (const node of nodesOf(old)) node.remove();
      const next = slots.slice(i + 1).flatMap(nodesOf)[0] || null;
      for (const node of nodesOf(slots[i])) el.insertBefore(node, next);
    });
    if (!el.firstChild) { forget(); host.replaceChildren(); } else if (!el.parentNode) host.replaceChildren(el);
  }
  return { draw, forget };
}
