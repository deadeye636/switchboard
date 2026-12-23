// backends/claude/model-windows.js — which context window the Claude CLI gives a model spec (#620).
//
// A Claude transcript names the model a turn ran on (`message.model`) and never the window. Whether that
// model ran at 200 000 or 1 000 000 tokens can depend on a `[1m]` suffix the transcript does not carry —
// so the window is looked up here, from the model plus whatever spec says `[1m]`.
//
// EVERY NUMBER BELOW WAS MEASURED, not read from documentation: `claude -p --model <spec> --output-format
// json` against an isolated home, CLI 2.1.270, reading `modelUsage.<model>.contextWindow`. A catalog is no
// substitute — Pi's lists `claude-sonnet-4-5` and `claude-opus-4-6` at 1 000 000, which is their `[1m]`
// value, not what the CLI applies to the bare spec. The measurements are on issue #620.
//
// Two decisions that are the owner's, not this file's:
//   - A `claude-*` model that is NOT in the table counts as 1 000 000. Every model released since the 4.7
//     line measured 1M; if a new one does not, the fill reads too low and the badge comes late — it can
//     never raise a false "handoff recommended", which is what #620 was filed about.
//   - Anything that is not a `claude-*` id (a template pointing the CLI at another provider) has no window
//     here at all, and so no fill.
'use strict';

const ONE_M = 1000000;
const BASE_200K = 200000;

// canonical model -> { base: window of the bare spec, oneM: window with `[1m]`, or null when the variant
// is not offered for it }. `oneM` equal to `base` means the suffix changes nothing for that model.
const WINDOWS = {
  // What the CLI now resolves `opus` / `sonnet` to; both measured at 1M bare and with the suffix (#754 T1).
  'claude-opus-5-5': { base: ONE_M, oneM: ONE_M },
  'claude-sonnet-5-5': { base: ONE_M, oneM: ONE_M },
  'claude-opus-5': { base: ONE_M, oneM: ONE_M },
  'claude-sonnet-5': { base: ONE_M, oneM: ONE_M },   // `sonnet[1m]` measured as claude-sonnet-5[1m] at 1M
  'claude-fable-5': { base: ONE_M, oneM: null },
  'claude-fable-5-1': { base: ONE_M, oneM: null },
  'claude-fable-5-2': { base: ONE_M, oneM: null },
  'claude-opus-4-8': { base: ONE_M, oneM: null },
  'claude-opus-4-7': { base: ONE_M, oneM: null },
  'claude-opus-4-6': { base: BASE_200K, oneM: ONE_M },
  // `[1m]` was refused on the measuring account (429 "Usage credits required for 1M context"); the CLI
  // names the variant 1M itself, so a session that did run as `[1m]` had 1M.
  'claude-sonnet-4-6': { base: BASE_200K, oneM: ONE_M },
  'claude-sonnet-4-5': { base: BASE_200K, oneM: ONE_M },
  'claude-opus-4-5': { base: BASE_200K, oneM: null },
  'claude-haiku-4-5': { base: BASE_200K, oneM: null },
  // Measured on CLI 2.1.357 (#931), where `haiku` resolves to it: 1M bare and with the suffix.
  'claude-haiku-5-5': { base: ONE_M, oneM: ONE_M },
};

// What the CLI's aliases resolved to, measured the same way. They move with CLI releases — and a user can
// point one elsewhere (`ANTHROPIC_DEFAULT_OPUS_MODEL`) — so an alias only NAMES A FAMILY once a turn has
// run: within that family, the canonical id the turn reports wins over what the alias would mean today.
const ALIASES = {
  opus: 'claude-opus-5',
  sonnet: 'claude-sonnet-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

// Specs that name no model at all: the CLI's own default. They say nothing about a window.
const NO_MODEL = new Set(['default']);

/** The family a canonical id belongs to (`claude-opus-4-6` -> `opus`), or null. */
function familyOf(model) {
  const m = /^claude-(opus|sonnet|haiku|fable)(?:-|$)/.exec(String(model || ''));
  return m ? m[1] : null;
}

/**
 * A model spec or id taken apart: `{ model, oneM, family }`, or null when it names no model.
 * Case and whitespace are ignored; a trailing `-YYYYMMDD` or `@<version>` is dropped (stored ids carry
 * dates: `claude-opus-4-5-20251101`); an alias becomes the canonical id it resolved to, and `family` is
 * set only for an alias — it is what lets a turn's own id win inside that family.
 */
function parseSpec(spec) {
  let s = String(spec == null ? '' : spec).trim().toLowerCase();
  if (!s) return null;
  const oneM = /\[1m\]$/.test(s);
  s = s.replace(/\[1m\]$/, '').trim();
  s = s.replace(/@[^@]*$/, '').replace(/-\d{8}$/, '');
  if (!s || NO_MODEL.has(s)) return null;
  if (ALIASES[s]) return { model: ALIASES[s], oneM, family: s };
  return { model: s, oneM, family: null };
}

/** Does this spec name the model the turn ran on — by id, or as the alias of its family? */
function namesModel(spec, ranOn) {
  if (!spec || !ranOn) return false;
  if (spec.model === ranOn.model) return true;
  return !!spec.family && spec.family === familyOf(ranOn.model);
}

/** The same question for a raw spec and the raw model a transcript reports — what the reader asks (#622). */
function specNamesModel(spec, model) {
  return namesModel(parseSpec(spec), parseSpec(model));
}

/** The window for a canonical model, with or without the `[1m]` variant; null for a non-Claude model. */
function windowFor(model, oneM) {
  if (typeof model !== 'string' || !model.startsWith('claude-')) return null;
  const entry = WINDOWS[model];
  if (!entry) return ONE_M;
  return oneM && entry.oneM ? entry.oneM : entry.base;
}

/**
 * The window a session's last turn ran against.
 *
 *   row.lastModelSpec   the last `/model <spec>` in the transcript, unless a later turn ran on a model it does
 *                       not name (the reader drops it then, #622). It decides the MODEL at once, even over
 *                       the model the last turn ran on, because the CLI applies a switch at once (#620, E9).
 *                       Two limits: an ALIAS only names a family, so a turn inside that family keeps its own
 *                       id; and a spec that yields no window (an alias the table does not know) falls back to
 *                       the turn's model rather than taking the fill away.
 *   row.lastModel       the model of the last turn with input
 *   configuredSpecs     every other spec that could carry `[1m]`, in the CLI's precedence (the stored launch
 *                       `--model`, the session's ANTHROPIC_MODEL, then the settings cascade)
 *
 * The VARIANT is not decided by precedence: of every spec naming that model — the transcript spec and each
 * configured one — the LARGEST window wins (#620, E12). The app reads configuration as it is now, not as it
 * was at launch, so a bare spec may be a stale one: a `/model <id>` typed before a later `[1m]` launch, an
 * alias higher in the cascade, a switch another session wrote into the global user settings. Taking the
 * larger window can make a badge late, never false — the same trade as an unknown model counting as 1M.
 * Precedence only breaks a tie, which is what `source` reports.
 *
 * One exception to "every spec naming that model" (#621): a CONFIGURED alias that names the model only by its
 * family does not count when a configured spec naming the model by its exact id OUTRANKS it. `opus[1m]` as a
 * user default says nothing about a session pinned to `claude-opus-4-6` by its launch or project settings —
 * the CLI took the pin, and the alias resolves to `claude-opus-5` today — and counting it hid that session's
 * badge for good. Rank decides here, not staleness: an alias ABOVE the pin is what the CLI applied, and a turn
 * on the pinned model under it means the alias was remapped there, so it still counts. So does an alias with
 * no exact spec above it, and a transcript spec never pushes one aside. Each of those can only make a badge
 * late, the E12 direction.
 *
 * Floor: a turn that sent more than 200 000 tokens cannot have run in a 200 000 window — but only where the
 * variant was inferred (a configured spec, the bare model, or a transcript alias matched by family). A
 * transcript spec naming a model by id is the CLI's own switch, and after `/model` to a 200 000 window the
 * fill may exceed it, which is what the CLI's status line shows too (it compacts on the next turn).
 * Returns `{ windowTokens, source }` or null.
 */
function resolveClaudeWindow(row, configuredSpecs = []) {
  const v = resolveClaudeVariant(row, configuredSpecs);
  return v ? { windowTokens: v.windowTokens, source: v.source } : null;
}

/**
 * The decision behind `resolveClaudeWindow`, kept whole so a second reader asks the same question instead of
 * collecting the candidates again (#754): `{ model, oneM, windowTokens, source, switched }` or null.
 *   model     the canonical model the decision is about
 *   oneM      the `[1m]` variant is in force AND it is a larger window than the bare spec would give — so a
 *             model whose bare window is already 1M, or an unknown `claude-*` id, answers false
 *   switched  the model is a `/model` spec's own, not the model the last turn ran on
 */
function resolveClaudeVariant(row, configuredSpecs = []) {
  if (!row) return null;
  const input = Number(row.lastInputTokens) || 0;
  const ranOn = parseSpec(row.lastModel);
  // A turn on another provider's model (a template that remaps an alias) has no Claude window, whatever a
  // `/model` alias in the transcript would mean for Claude.
  if (ranOn && !ranOn.model.startsWith('claude-')) return null;

  const spec = parseSpec(row.lastModelSpec);
  // By FAMILY only (an alias whose family the turn's model belongs to): the model is the turn's, so the
  // variant is inferred like a configured spec's — and the floor below still applies to it.
  const byFamily = !!(spec && ranOn && spec.model !== ranOn.model && namesModel(spec, ranOn));
  // Otherwise a spec with a window is the CLI's own switch and names the model (E9).
  const switched = !!(spec && !byFamily && windowFor(spec.model, false) != null);
  const model = switched ? spec.model : ranOn && ranOn.model;
  if (!model) return null;

  // Every spec naming that model, highest precedence first. `inferred` is false only for the switch itself.
  const candidates = [];
  if (switched || byFamily) candidates.push({ oneM: spec.oneM, source: 'transcript-spec', inferred: byFamily });
  const configured = configuredSpecs.map(parseSpec).filter((c) => namesModel(c, { model }));
  // A configured alias matched by family alone steps aside for an exact id that OUTRANKS it (#621).
  const firstExact = configured.findIndex((c) => c.model === model);
  configured.forEach((c, rank) => {
    if (c.model !== model && firstExact !== -1 && firstExact < rank) return;
    candidates.push({ oneM: c.oneM, source: 'configured-spec', inferred: true });
  });
  let best = null;
  for (const candidate of candidates) {
    const windowTokens = windowFor(model, candidate.oneM);
    if (!best || windowTokens > best.windowTokens) best = { windowTokens, source: candidate.source, inferred: candidate.inferred };
  }
  if (!best) best = { windowTokens: windowFor(model, false), source: 'model', inferred: true };
  if (best.windowTokens == null) return null;

  const bare = windowFor(model, false);
  if (best.inferred && input > BASE_200K && best.windowTokens < ONE_M) {
    return { model, oneM: ONE_M > bare, windowTokens: ONE_M, source: 'floor', switched };
  }
  return { model, oneM: best.windowTokens > bare, windowTokens: best.windowTokens, source: best.source, switched };
}

/**
 * What a hook payload says about the window (#931): `{ model, windowTokens }` or null. Measured on CLI 2.1.357: `PreToolUse`,
 * `PostToolUse` and `Stop` carry `model` and `context_window.context_window_size`, `UserPromptSubmit` does not. The size is the
 * model's full window, also when `--autocompact` sets an earlier compaction. A model of another provider stays without a window.
 */
function readContextReport(payload) {
  const spec = parseSpec(payload && payload.model);
  const size = payload && payload.context_window && payload.context_window.context_window_size;
  if (!spec || !spec.model.startsWith('claude-') || !Number.isInteger(size) || size <= 0) return null;
  return { model: spec.model, windowTokens: size };
}

// The CLI writes its end-of-turn lines (`stop_hook_summary`, `turn_duration`) just after the `Stop` hook.
const AFTER_STOP_MS = 5000;

/**
 * The CLI's own report (`row.reportedWindow`, `{ model, windowTokens, at }`) over the resolved window `v`, for the same model.
 * A report that came at the session's last entry decides: it is what the turn ran against. Only a `/model` spec in the transcript that
 * names a larger window stays above it: it may have been typed right after the turn.
 * An older one describes an earlier turn. The session may have been switched, or resumed with another variant, since: a
 * `/model` spec in the transcript decides as it always did (E9), and else the larger window wins (E12: late, never false).
 * A turn that did not fit in the reported window did not run in it.
 */
function applyReport(row, v) {
  const report = v && row && row.reportedWindow;
  if (!report || report.model !== v.model || !(report.windowTokens > 0)) return v;
  if ((Number(row.lastInputTokens) || 0) > report.windowTokens) return v;
  // The same window: nothing to decide, but the CLI did say it, and the flow asks when.
  if (v.windowTokens === report.windowTokens) return { ...v, reportedAt: report.at };
  if (v.source === 'transcript-spec' && v.windowTokens > report.windowTokens) return v;
  const last = row.lastEntryAt ? Date.parse(row.lastEntryAt) : NaN;
  const current = Number.isFinite(report.at) && Number.isFinite(last) && last <= report.at + AFTER_STOP_MS;
  if (!current && (v.source === 'transcript-spec' || v.windowTokens > report.windowTokens)) return v;
  return { ...v, windowTokens: report.windowTokens, source: 'reported', reportedAt: report.at };
}

// How far before the auto-compact window the CLI compacts. Measured on 2.1.357 (`get_context_usage`, `autoCompactThreshold`):
// 33 000 tokens before it for every size from 100k to 1M, and before the model's window where the size is larger than that.
const COMPACT_BUFFER = 33000;

/**
 * The token count at which a session launched with these options compacts by itself (#957), or null when the options fix no
 * size (`auto`, empty): the CLI's own default changes between versions, so it is never assumed.
 * The option's forms are the CLI's: `500k`, `1m`, `200000`, and `200` as shorthand for 200k.
 */
function compactionPoint({ launchOptions, windowTokens } = {}) {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(String((launchOptions && launchOptions.autocompact) || '').trim());
  if (!m || !(windowTokens > 0)) return null;
  const n = Number(m[1]);
  const size = m[2] ? n * (m[2].toLowerCase() === 'm' ? 1000000 : 1000) : n < 1000 ? n * 1000 : n;
  const at = Math.min(size, windowTokens) - COMPACT_BUFFER;
  return at > 0 ? Math.round(at) : null;
}

/** Is there only one window this model can run in, by the measured table? An id the table does not know answers false. */
function hasSingleWindow(model) {
  const entry = WINDOWS[model];
  return !!entry && (entry.oneM === null || entry.oneM === entry.base);
}

module.exports = { compactionPoint, hasSingleWindow, readContextReport, applyReport, WINDOWS, ALIASES, parseSpec, familyOf, specNamesModel, windowFor, resolveClaudeWindow, resolveClaudeVariant };
