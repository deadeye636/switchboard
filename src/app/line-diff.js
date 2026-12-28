// app/line-diff.js — two texts as a unified diff, for files no version control knows (#964, spec 57). Pure, no state.
//
// Where a repository answers, its own diff is used (vcs.js). This is for a pair of copies the app holds itself. It compares whole lines
// and ignores how a line ends.
'use strict';

const CONTEXT = 3;
const MAX_CELLS = 4e6; // past this the changed stretch is shown as one block instead of being compared line by line

const linesOf = (text) => {
  const lines = String(text || '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

/** The stretch that differs, as rows `[' ' | '-' | '+', text]`, by the longest common subsequence. */
function rowsOf(a, b) {
  const rows = [];
  const width = b.length + 1;
  if (a.length * b.length > MAX_CELLS) return [...a.map((t) => ['-', t]), ...b.map((t) => ['+', t])];
  const best = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      best[i * width + j] = a[i] === b[j] ? best[(i + 1) * width + j + 1] + 1 : Math.max(best[(i + 1) * width + j], best[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { rows.push([' ', a[i]]); i++; j++; }
    else if (i < a.length && (j >= b.length || best[(i + 1) * width + j] >= best[i * width + j + 1])) rows.push(['-', a[i++]]);
    else rows.push(['+', b[j++]]);
  }
  return rows;
}

/** The hunks of a unified diff, without file headers. Empty when no line differs. */
function unifiedDiff(before, after) {
  const a = linesOf(before);
  const b = linesOf(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.max(0, head - CONTEXT);
  const rows = [
    ...a.slice(from, head).map((t) => [' ', t]),
    ...rowsOf(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail, a.length - tail + CONTEXT).map((t) => [' ', t]),
  ];
  const out = [];
  let at = [from, from]; // lines passed in either text
  let i = 0;
  const step = ([sign]) => { if (sign !== '+') at[0]++; if (sign !== '-') at[1]++; };
  while (i < rows.length) {
    let first = i;
    while (first < rows.length && rows[first][0] === ' ') first++;
    if (first === rows.length) break;
    const start = Math.max(i, first - CONTEXT);
    // To the last change that has no longer unchanged stretch before it than two contexts.
    let last = first;
    for (let k = first; k < rows.length && k - last <= CONTEXT * 2; k++) if (rows[k][0] !== ' ') last = k;
    const end = Math.min(rows.length, last + CONTEXT + 1);
    while (i < start) step(rows[i++]);
    const begins = [...at];
    const hunk = rows.slice(start, end);
    while (i < end) step(rows[i++]);
    const range = (n) => { const len = at[n] - begins[n]; return `${len ? begins[n] + 1 : begins[n]},${len}`; };
    out.push(`@@ -${range(0)} +${range(1)} @@`);
    for (const [sign, text] of hunk) out.push(sign + text);
  }
  return out.join('\n');
}

module.exports = { unifiedDiff };
