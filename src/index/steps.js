// Writes in STEPS, so that applying a large scan never holds the main thread for long (#951).
//
// A write path is a generator that yields between batches. `runNow` runs one to its end at once, for a caller that needs the result
// before it goes on. `createStepRunner` runs them one step per event-loop turn, and terminals, IPC and timers get their turn between.
//
// Two rules follow for whoever writes such a generator:
//   - every step leaves a state the next launch can go on from: a quit drops what is left;
//   - what was true in the last step may not be true in this one (a deleted session, a removed project), so ask again.
//
// Electron-free, db-free.
'use strict';

const { noteWork } = require('../perf');

function runNow(steps) {
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
}

/**
 * How much one step may write, in characters of turn text. Measured on a real store: 250,000 took 123 to 140 ms, 100,000 stays under
 * the 100 ms a step may take. A session weighs something without any text too: its row, its metrics, its changes.
 */
const STEP_CHARS = 100000;
const SESSION_CHARS = 2500;

/** What the current step has written so far. One per job, shared by everything the job calls. */
function createBudget(limit = STEP_CHARS) {
  let spent = 0;
  return {
    limit,
    /** Would `chars` more be too much for this step? Never for the first thing in it. */
    full: (chars) => spent > 0 && spent + chars > limit,
    spend(chars) { spent += chars; },
    /** To be called right after a `yield`. */
    renew() { spent = 0; },
  };
}

/**
 * Jobs in lanes: in the order they came within a lane, the lanes in turn. One step per event-loop turn, whatever lane it is from.
 */
function createStepRunner() {
  const lanes = new Map();   // lane -> [{ steps, label, stopped, done }]
  let ticking = false;

  function step(lane) {
    const jobs = lanes.get(lane);
    const job = jobs[0];
    let end = null;
    if (job.stopped()) end = { stopped: true };
    else {
      const worked = noteWork(job.label);
      try {
        const { done } = job.steps.next();
        if (done) end = {};
      } catch (error) { end = { error }; } finally { worked(); }
    }
    // To the back, so the other lanes get the next turn.
    lanes.delete(lane);
    if (end) jobs.shift();
    if (jobs.length) lanes.set(lane, jobs);
    if (end) job.done(end);
  }

  function tick() {
    ticking = false;
    if (!lanes.size) return;
    // Whatever a `done` throws, the other jobs go on.
    try { step(lanes.keys().next().value); } finally { go(); }
  }

  function go() {
    if (ticking || !lanes.size) return;
    ticking = true;
    setImmediate(tick);
  }

  return {
    /**
     * `done({ error?, stopped? })` is called once, after the last step. `stopped` is asked before every step; when it says yes the rest
     * of the job is dropped. `now` runs the first step at once when nothing else waits.
     */
    add(lane, steps, { label, stopped = () => false, done = () => {}, now = false }) {
      const idle = !lanes.size;
      if (!lanes.has(lane)) lanes.set(lane, []);
      lanes.get(lane).push({ steps, label, stopped, done });
      try { if (now && idle) step(lane); } finally { go(); }
    },
  };
}

/** The one runner of the app: the cold scan and the index worker's replies share it, or two steps would run back to back. */
const indexSteps = createStepRunner();

module.exports = { runNow, createBudget, createStepRunner, indexSteps, STEP_CHARS, SESSION_CHARS };
