'use strict';
// usage-limits.js — what a session's own agent may ask about the usage limits of its account (#1008, spec 56), so that it can decide
// when to pause.
//
// It only hands on what the app holds: the last answer of the app's own usage poll (`record`, fed by `collectUsage` in main.js), or
// the stored last good reading while nothing has been polled since the start. It never asks a provider and starts no process, so an
// agent that asks often costs nothing, and the age of the reading is part of the answer.
//
// The answer is built field by field. A reading may carry more than the limits (a plan, amounts of money), and none of that goes out.
// Electron-free, db-free, no IPC, names no backend.

const usageWindows = require('./usage-windows');

const MAX_NOTE_CHARS = 200;
const MIN_MS = 60000;

let ctx = null;
const latest = new Map();   // backend id -> { reading, at }

/**
 * @param {object} context
 *   readers() -> the descriptors whose usage is read now   accountOf(backendId) -> the id whose account a session of it runs on
 *   isTemplate(backendId) -> boolean   stored(backendId) -> { usage, fetchedAt } | null   sampler   optionally now()
 */
function init(context) {
  ctx = context;
  latest.clear();
}

const now = () => (ctx.now ? ctx.now() : Date.now());
const msOf = (iso) => { const ms = typeof iso === 'string' && iso ? Date.parse(iso) : NaN; return Number.isFinite(ms) ? ms : null; };
const percentOf = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : null);
const isoOf = (ms) => (ms === null ? null : new Date(ms).toISOString());

/** One answer of the app's usage poll, good or not. */
function record(reading, at = now()) {
  if (reading && reading.backendId) latest.set(reading.backendId, { reading, at });
}

/** The reading the app holds for a backend and when it was true: `{ reading, at }`, or null. */
function held(id) {
  const polled = latest.get(id);
  if (polled) {
    const { reading } = polled;
    return { reading, at: reading.live === false ? msOf(reading.observedAt) : reading._stale ? msOf(reading._cachedAt) : polled.at };
  }
  let stored = null;
  try { stored = ctx.stored(id); } catch { stored = null; }
  if (!stored || !stored.usage) return null;
  return { reading: stored.usage, at: msOf(stored.usage.live === false ? stored.usage.observedAt : stored.fetchedAt) };
}

// `fresh`: the reading is about as new as the poll makes it. An old one gets no projection, which would start from then and could end in
// the past, and no reset in words ("13:00"), which does not say of which day.
function limitOf(bucket, projection, fresh) {
  const resetMs = msOf(bucket.resetsAt);
  const over = resetMs !== null && resetMs <= now();
  const used = over ? null : percentOf(bucket.percent);
  const projected = fresh && !over && projection && Number.isFinite(projection.projectedAtReset) ? percentOf(projection.projectedAtReset) : null;
  return {
    name: String(bucket.cardLabel || bucket.label || bucket.key),
    percentUsed: used,
    percentLeft: used === null ? null : Math.max(0, 100 - used),
    resetsAt: isoOf(resetMs),
    ...(resetMs === null && fresh && bucket.reset ? { resets: String(bucket.reset).slice(0, MAX_NOTE_CHARS) } : {}),
    resetsInMinutes: resetMs === null || over ? null : Math.ceil((resetMs - now()) / MIN_MS),
    windowMinutes: Number(bucket.windowMinutes) > 0 ? Number(bucket.windowMinutes) : null,
    ...(projected === null ? {} : { projectedPercentAtReset: projected, reachesLimitAt: projection.reachesLimitAt || 'not before the reset' }),
    ...(over ? { note: 'This limit has been reset since it was measured. What is used of it now is not known.' } : {}),
  };
}

// Why a reading is old or missing, in the words the status bar uses; null for a good one.
function noteOf(reading) {
  const text = reading._stale ? reading._staleMessage
    : reading._error || reading._rateLimited || reading._noData ? (reading.message || (reading._noData ? 'No limit has been reported yet.' : 'The limits could not be read.'))
      : reading.limitReachedMessage ? `When measured: ${reading.limitReachedMessage}` : null;
  return text ? String(text).slice(0, MAX_NOTE_CHARS) : null;
}

function describe(backend, projections) {
  const name = String(backend.label || backend.id);
  const found = held(backend.id);
  if (!found) return { backend: name, limits: [], note: 'Switchboard has no reading yet.' };
  const { reading, at } = found;
  const fresh = at !== null && now() - at <= usageWindows.AS_OF_AFTER_MS;
  const limits = (Array.isArray(reading.buckets) ? reading.buckets : []).filter(Boolean)
    .map((b) => limitOf(b, projections.get(`${backend.id}|${b.key}`), fresh));
  const credits = reading.quota ? percentOf(reading.quota.percent) : null;
  const note = noteOf(reading);
  const measured = limits.length || credits !== null;
  return {
    backend: name,
    ...(measured ? { reading: reading.live === false ? 'from the last run of the CLI' : 'asked from the provider', measuredAt: isoOf(at), ageSeconds: at === null ? null : Math.max(0, Math.round((now() - at) / 1000)) } : {}),
    limits,
    ...(credits === null ? {} : { credits: { percentUsed: credits, percentLeft: Math.max(0, 100 - credits) } }),
    ...(note ? { note } : {}),
  };
}

const OWN_OFF = 'The limits of this session\'s own backend are not read, because it is switched off in Switchboard\'s settings. None of the entries is its own.';
const TEMPLATE = 'This session runs on a template. If that uses another endpoint or key, the limits marked thisSession do not apply to it.';

/**
 * The question of ONE session: a function answering `{ backends, note? }`, its own account first, or null when the app reads no limits
 * for the CLI it runs on, so that its tool is not offered. `null` in a field means "not known".
 */
function forBackend(backendId) {
  const own = ctx.accountOf(backendId);
  if (!own) return null;
  return () => {
    const readers = ctx.readers().slice().sort((a, b) => (b.id === own) - (a.id === own));
    // Asked each time: a backend can be switched off while its session runs, and a template runs with its CLI switched off.
    const note = !readers.some((b) => b.id === own) ? OWN_OFF : ctx.isTemplate(backendId) ? TEMPLATE : null;
    const projections = new Map(usageWindows.describeAll(ctx.sampler, now()).map((p) => [`${p.backendId}|${p.window.key}`, p.projection]));
    return {
      backends: readers.map((b) => ({ ...describe(b, projections), ...(b.id === own ? { thisSession: true } : {}) })),
      ...(note ? { note } : {}),
    };
  };
}

module.exports = { init, record, forBackend };
