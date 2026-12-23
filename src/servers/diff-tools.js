/**
 * diff-tools.js — the agent-facing `diff` tool group (spec 34, two-phase since #912): the tool definitions, the words of
 * their answers, and what one registration remembers of its reviews. No socket, no window, no electron: the bridge opens
 * the diff and hands the user's decision in, and `notify` (src/app/session-notice.js) is how a session is told later.
 *
 * WHY TWO PHASES. A review takes the user as long as it takes, and a model does not wait that long: Codex ended its turn after
 * about 200 s of an open call and never saw the late answer; asked to poll, it gave up as early (spec 49, "The diff
 * group"). So `openDiff` waits a short time and then answers PENDING with an id, `diffResult` answers the decision, and a
 * decision nobody was waiting for is announced to the session, which starts a turn there.
 *
 * The server writes no file. An answer is one `text` item; its first word is the state.
 */
'use strict';

const crypto = require('crypto');

const OPEN_WAIT_MS = 45 * 1000;
const MAX_WAIT_SECONDS = 45;
// An agent that is still asking fetches the decision by itself within this time; only then is it worth a turn.
const NOTICE_GRACE_MS = 5 * 1000;
// Decided reviews kept for a repeated question, and the bound on ones nobody has fetched yet.
const KEEP_FETCHED = 20;
const KEEP_UNFETCHED = 200;

const DIFF_TOOLS = [
  {
    name: 'openDiff',
    description: 'Show the user a proposed new version of a file as a diff and ask for their decision. '
      + 'This tool does NOT write the file: Switchboard never changes it. The user may accept the change, '
      + 'reject it, or edit it before accepting. The answer is ACCEPTED, REJECTED, or ACCEPTED_WITH_EDITS '
      + 'followed by the final content. If it is accepted, apply the result yourself with your own edit tool. '
      + 'A user who takes longer gives PENDING with an id: diffResult has the decision then. Never write the file while it is pending.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'The file to change; relative paths resolve against the project.' },
        newContent: { type: 'string', description: 'The complete proposed content of the file.' },
        tabName: { type: 'string', description: 'Optional title for the review; defaults to the file name.' },
      },
      required: ['filePath', 'newContent'],
    },
  },
  {
    name: 'diffResult',
    description: 'The user\'s decision on a diff openDiff answered PENDING for: ACCEPTED, REJECTED, ACCEPTED_WITH_EDITS followed by '
      + 'the final content, PENDING while the user has not decided, or NOT_DECIDED when the review ran out of time. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The id openDiff answered.' },
        waitSeconds: { type: 'number', description: `Optional. Wait up to this many seconds (at most ${MAX_WAIT_SECONDS}) for the decision. Omit it to answer at once.` },
      },
      required: ['id'],
    },
    // True of this tool, and a CLI that asks before a tool call then need not ask for every look at the state.
    annotations: { readOnlyHint: true },
  },
];

const noticeText = (id) => `Switchboard: the user has decided on the diff review ${id}. Call diffResult with this id for the decision.`;

function pendingText(id, announced) {
  return `PENDING ${id}\nThe user has not decided yet. Do not write the file. `
    + (announced
      ? 'You need not keep asking: when nothing else is left to do, end your turn. Switchboard sends you a message once the user has decided; call diffResult with this id then.'
      : `Call diffResult with this id and waitSeconds ${MAX_WAIT_SECONDS} for the decision. If your turn ends first, ask the user to tell you when they have decided, and call it then.`);
}

/** The words for a decision the bridge hands in. Running out of time is not a rejection (#912). */
function decisionText(result) {
  if (result.action === 'accept-edited') return `ACCEPTED_WITH_EDITS\n${result.content}`;
  if (result.action === 'accept') return 'ACCEPTED';
  if (result.reason === 'timeout') return 'NOT_DECIDED\nThe user did not decide in time. This is not a rejection, and the file must not be changed on it. Open the diff again if the change is still wanted.';
  return 'REJECTED';
}

/**
 * The reviews of one registration.
 * @param {{ notify?: { send: (text: string, wanted: () => boolean) => void, recheck?: () => void } | null, graceMs?: number }} [opts]
 *   `notify` starts a turn in the session; without one a late decision waits until the agent asks.
 */
function createDiffReviews({ notify = null, graceMs = NOTICE_GRACE_MS } = {}) {
  const records = new Map(); // id -> { id, text, byUser, fetched, announced, waiters, timer }
  let closed = false;
  let decisions = 0;

  function open() {
    const rec = { id: crypto.randomUUID(), text: null, byUser: false, fetched: false, announced: false, decidedAt: 0, waiters: new Set(), timer: null };
    records.set(rec.id, rec);
    return rec;
  }

  function prune() {
    const decided = [...records.values()].filter((r) => r.text !== null).sort((a, b) => a.decidedAt - b.decidedAt);
    for (const [fetched, keep] of [[true, KEEP_FETCHED], [false, KEEP_UNFETCHED]]) {
      const rows = decided.filter((r) => r.fetched === fetched);
      while (rows.length > keep) records.delete(rows.shift().id);
    }
  }

  // A decision no open call takes to the agent. Announced once, and only a decision of the user's: a review that ran out of
  // time, or whose window or session is gone, is not worth a turn.
  function announceLater(rec) {
    if (!notify || closed || rec.announced || rec.fetched || !rec.byUser) return;
    rec.announced = true;
    rec.timer = setTimeout(() => {
      rec.timer = null;
      const wanted = () => !closed && !rec.fetched;
      if (wanted()) notify.send(noticeText(rec.id), wanted);
    }, graceMs);
    if (rec.timer.unref) rec.timer.unref();
  }

  /** The decision, or the end of the review. `result` is the bridge's `{ action, content, reason }`. */
  function settle(rec, result) {
    if (rec.text !== null) return;
    rec.text = decisionText(result);
    rec.byUser = !result.reason;
    rec.decidedAt = ++decisions;
    if (rec.waiters.size) {
      const waiting = [...rec.waiters];
      rec.waiters.clear();
      for (const done of waiting) done();
    } else {
      announceLater(rec);
    }
    prune();
  }

  /** Resolves when the review is decided, or after `ms`. */
  function wait(rec, ms) {
    if (rec.text !== null || !(ms > 0)) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { clearTimeout(timer); rec.waiters.delete(done); resolve(); };
      rec.waiters.add(done);
      timer = setTimeout(done, ms);
    });
  }

  const answer = (rec) => (rec.text !== null ? rec.text : pendingText(rec.id, !!notify));

  /** `text` was handed to the transport; `delivered` is false when the client had hung up, so nobody read it. */
  function answered(rec, text, delivered) {
    if (rec.text === null || text !== rec.text) {
      // Decided between the PENDING answer and now, with nobody waiting: settle announced it.
      return;
    }
    if (!delivered) { announceLater(rec); return; }
    rec.fetched = true;
    prune();
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    if (rec.announced && notify && typeof notify.recheck === 'function') notify.recheck();
  }

  /** The session ended: nothing is announced any more. */
  function close() {
    closed = true;
    for (const rec of records.values()) if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
  }

  return { open, settle, wait, answer, answered, close, get: (id) => (typeof id === 'string' ? records.get(id) || null : null) };
}

module.exports = { DIFF_TOOLS, OPEN_WAIT_MS, MAX_WAIT_SECONDS, createDiffReviews, noticeText };
