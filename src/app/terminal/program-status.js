'use strict';
// --- OSC 7501, the Program Status Protocol, as one terminal's busy / idle / waiting (#936) ---
//
// A CLI that sends its state unasked (`OSC 7501 ; state=<state>:app=<name>[:kind=<kind>][:msg=<base64>] ST`) is believed over
// what its store lets us work out. Which program may speak is the backend's declaration, `programStatus: { app }`: another
// program started inside the same terminal can send reports of its own, and they are not this session's.
//
// What a report becomes is the shape a terminal binding posts (`{ kind, prompt_kind }`), so `deliverBindSignal` treats both the
// same. The message is dropped here: for a question it is the command or the question itself, which can hold a secret.
//
// The end of a turn waits SETTLE_MS before it is told. Hermes says `done` before it takes the prompt queued behind the turn: 110 to
// 197 ms later it says `working` again (measured on 1.1.1), and a "Ready" in between would be wrong.
// Free of Electron and of any backend, so it is tested by itself (`test/program-status.test.js`). Spec 05, "OSC 7501".

const START = '\x1b]7501;';
const REPORT = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const CARRY_MAX = 4096; // a message is 2048 bytes at most, 2732 characters as base64

const SETTLE_MS = 400;

const KIND_OF_STATE = new Map([['working', 'busy'], ['blocked', 'waiting'], ['idle', 'idle'], ['done', 'idle'], ['error', 'idle']]);
const PROMPT_KIND = new Map([['permission', 'confirm'], ['auth', 'input'], ['question', 'custom']]);

// The start of a report the chunk cut off, to be read with the next one. '' when there is none.
function cutOff(rest) {
  const at = rest.lastIndexOf(START); // an earlier one was never closed
  if (at >= 0) return rest.length - at <= CARRY_MAX ? rest.slice(at) : '';
  for (let n = Math.min(START.length - 1, rest.length); n > 0; n--) if (rest.endsWith(START.slice(0, n))) return rest.slice(-n);
  return '';
}

function fieldsOf(payload) {
  const out = new Map();
  for (const pair of payload.split(':')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && !out.has(pair.slice(0, eq))) out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

/**
 * @param {{ app: string }} declared  the backend's `programStatus`
 * @param {(change: { kind: 'busy'|'idle'|'waiting'|'interrupted', prompt_kind?: string, by?: string }) => void} deliver
 *   gets each change, a repeated state once. The end of a turn comes SETTLE_MS late, and not at all when another report follows
 *   within that time. An idle that ends no turn is not delivered: the one a CLI says at its start, or after a question about a
 *   command of the user's own (`/new`) was answered. It would read as "the agent finished".
 *   A turn that ends in `idle` instead of `done` or `error` was cancelled (that is the protocol's word for it), so it is the
 *   user's own interrupt. A CLI that lost the result says the same, and is read the same.
 * @param {{ settleMs?: number }} [options]  for a test
 * @returns {{ read(chunk: string, seen?: { busy: boolean }): void, stop(): void, reporting: boolean }}
 *   `seen.busy` is what the store had said before the first report. `reporting` is true from the first report on: only then
 *   does this terminal state its own state, so an older version of the CLI stays with what its store says. `stop` drops an end
 *   that still waits.
 */
function createProgramStatus(declared, deliver, { settleMs = SETTLE_MS } = {}) {
  const app = String((declared && declared.app) || '');
  let carry = '';
  let last = null;
  let turn = false; // a turn began and has not ended
  let settling = null;
  const stop = () => { clearTimeout(settling); settling = null; };
  return {
    get reporting() { return last !== null; },
    stop,
    read(chunk, seen = {}) {
      const text = carry + chunk;
      let end = 0;
      for (const m of text.matchAll(REPORT)) {
        end = m.index + m[0].length;
        const f = fieldsOf(m[1]);
        // `id` names a record of its own inside the program (one of several jobs), not the program's state.
        const kind = f.get('app') === app && !f.has('id') ? KIND_OF_STATE.get(f.get('state')) : undefined;
        if (!kind) continue;
        const change = kind === 'waiting' ? { kind, prompt_kind: PROMPT_KIND.get(f.get('kind')) || 'custom' } : { kind };
        const key = `${change.kind}:${change.prompt_kind || ''}`;
        if (key === last) continue;
        const first = last === null;
        if (first && seen.busy) turn = true;
        last = key;
        if (kind !== 'idle') {
          if (kind === 'busy') turn = true;
          stop();
          deliver(change);
          continue;
        }
        if (!turn) continue;
        turn = false;
        const ended = f.get('state') === 'idle' && !first ? { kind: 'interrupted', by: 'user' } : change;
        settling = setTimeout(() => { settling = null; deliver(ended); }, settleMs);
        if (typeof settling.unref === 'function') settling.unref();
      }
      carry = cutOff(text.slice(end));
    },
  };
}

module.exports = { createProgramStatus };
