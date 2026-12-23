'use strict';
// The questions the app asked about the built-in browser and the SSH hosts, as steps of the session flow (#952, #954).
//
// They are in no transcript: the app asked them and recorded the answer in the session's timeline. Main adds them to the
// snapshot after the read, so the Flow tab and every export (which all start from the snapshot) show them. Pure.

const KINDS = ['browser-permission', 'ssh-permission'];
const MAX = 200;

/** Adds one `event` step per recorded question to the main lane, behind the last step that is not later. Mutates and answers `snapshot`. */
function withAppEvents(snapshot, events) {
  const lanes = (snapshot && Array.isArray(snapshot.lanes) && snapshot.lanes) || [];
  const main = lanes.find((l) => l.kind === 'main') || lanes[0];
  if (!main || !Array.isArray(snapshot.steps) || !snapshot.steps.length || !Array.isArray(events)) return snapshot;
  const picked = events
    .filter((e) => e && KINDS.includes(e.kind))
    .map((e) => ({ ts: typeof e.at === 'number' ? e.at : Date.parse(e.at), label: String(e.label || 'Asked'), entry: String(e.detail || '') }))
    .filter((e) => Number.isFinite(e.ts))
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX);
  if (!picked.length) return snapshot;
  const out = [];
  let next = 0;
  let turn = null;
  const add = (e, n) => out.push({
    id: `s:${main.id}:app:${n}:${e.ts}:0`, laneId: main.id, ordinal: 0, turn, kind: 'event', label: `${e.label}${e.entry ? `: ${e.entry}` : ''}`, ts: e.ts,
    source: { sourceId: 'app', line: n, byteOffset: 0 }, checkpoint: null, tokens: null, flags: [], detail: { text: e.entry },
  });
  for (const step of snapshot.steps) {
    // The first step stays first: it is where the session starts.
    while (out.length && next < picked.length && Number.isFinite(step.ts) && step.ts > picked[next].ts) { add(picked[next], next); next += 1; }
    out.push(step);
    if (step.laneId === main.id && step.turn != null) turn = step.turn;
  }
  for (; next < picked.length; next += 1) add(picked[next], next);
  out.forEach((s, i) => { s.ordinal = i; });
  snapshot.steps = out;
  return snapshot;
}

module.exports = { withAppEvents, KINDS };
