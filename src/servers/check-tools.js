/**
 * check-tools.js — the `check` tool group of a project check's own session (#964, spec 57): schemas, argument checks and a pure
 * `run`. No socket, no Electron: the run's object (src/app/check-run.js `forSession`) arrives as `entry.check`.
 *
 * Both tools only hand a list to the app and change nothing in the project, which is what `readOnlyHint` says: a CLI in its
 * read-only mode may then call them without asking.
 */
'use strict';

const NO_CHECK = 'This session is not a project check.';
const FAILED = 'The request could not be completed.';
const MAX_FINDINGS = 10;
const MAX_OTHER = 20;
const MAX_FILES = 20;
const MAX_CHANGED = 200;
const MAX_TITLE = 140;
const MAX_TEXT = 2000;

const { AREAS: CHECKS } = require('../app/check-prompts');

const EFFORTS = ['small', 'large'];
const GAINS = ['high', 'medium', 'low'];
const HELPS = ['mistakes', 'speed', 'text'];
const SEVERITIES = ['severe', 'medium', 'minor'];

const OTHER_SCHEMA = {
  type: 'array',
  description: 'Likely defects of the project itself that you came across (a wrong result, lost or leaked data, a security hole, a broken script). '
    + 'Only what you saw in the file; do not go looking, and leave out what may be intended. Empty when the prompt asks for none.',
  items: {
    type: 'object',
    properties: {
      file: { type: 'string' }, line: { type: 'integer' }, problem: { type: 'string', description: 'What is wrong and how you know.' },
      severity: {
        type: 'string', enum: SEVERITIES,
        description: 'severe: a wrong figure, lost or leaked data, or a security hole. medium: something does not work as it should and somebody will notice. minor: cosmetic, rare or harmless.',
      },
    },
    required: ['problem', 'severity'],
  },
};

const CHECK_TOOLS = [
  {
    name: 'reportFindings',
    annotations: { readOnlyHint: true },
    description: `Hand over what the check found. Call it once, at the end, with at most ${MAX_FINDINGS} findings, the one with the largest effect first. `
      + 'An empty list is a good result: it means there is nothing to do. The user picks from the list; nothing is changed by this call.',
    inputSchema: {
      type: 'object',
      properties: {
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              check: { type: 'string', enum: CHECKS },
              title: { type: 'string', description: 'What is wrong, in one short sentence of at most 80 characters. The list shows only this until the user opens the finding.' },
              file: { type: 'string', description: 'The file to change, relative to the project, or absolute when it lies outside.' },
              line: { type: 'integer' },
              files: { type: 'array', items: { type: 'string' }, description: 'Every other file the change edits, one path each, relative to the project. Not the ones you only mention.' },
              problem: { type: 'string', description: 'What goes wrong in this project because of it. One or two sentences.' },
              proposal: { type: 'string', description: 'The change, exact enough to be made without asking again.' },
              effort: { type: 'string', enum: EFFORTS, description: 'small: a few lines, done in minutes. large: text is moved between files, a file is split or rewritten, or many places change.' },
              gain: { type: 'string', enum: GAINS, description: 'How much the change brings. high: it shows in most sessions or prevents a costly mistake. medium: it shows now and then. low: the user would hardly miss it.' },
              helps: { type: 'string', enum: HELPS, description: 'By what it helps most. mistakes: it prevents wrong work. speed: work gets done faster. text: less text in every session.' },
              byHand: { type: 'string', description: 'Optional. What the user has to change outside the project for this (global files, memory, settings of an account). Never put it into the proposal.' },
              tokens: { type: 'integer', description: 'Optional. About how many tokens every session saves.' },
              question: { type: 'string', description: 'Optional. Only when the change depends on something the user alone can decide.' },
              recommendation: { type: 'string', description: 'Your answer to the question. Required with a question.' },
            },
            required: ['check', 'title', 'file', 'problem', 'proposal', 'effort', 'gain', 'helps'],
          },
        },
        other: OTHER_SCHEMA,
      },
      required: ['findings'],
    },
  },
  {
    name: 'reportResult',
    annotations: { readOnlyHint: true },
    description: 'Say what became of the findings the user accepted. Call it once, after the last one.',
    inputSchema: {
      type: 'object',
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, done: { type: 'boolean' }, note: { type: 'string', description: 'What was changed, or why it was skipped. One sentence.' } },
            required: ['id', 'done'],
          },
        },
        files: { type: 'array', items: { type: 'string' }, description: 'Every file you changed, created or deleted for this, one path each, relative to the project. The user sees the list and can take each one back.' },
        other: OTHER_SCHEMA,
      },
      required: ['results', 'files'],
    },
  },
];
const CHECK_TOOL_NAMES = CHECK_TOOLS.map((t) => t.name);

const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
const ok = (text) => ({ content: [{ type: 'text', text }] });
const textOf = (v) => (typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '');
const lineOf = (v) => (Number.isInteger(v) && v > 0 ? v : null);

class Refusal extends Error {}

function oneOf(value, allowed, what) {
  if (!allowed.includes(value)) throw new Refusal(`${what} must be one of ${allowed.join(', ')}.`);
  return value;
}

function listOf(value, name, max) {
  if (!Array.isArray(value)) throw new Refusal(`${name} must be a list.`);
  if (value.length > max) throw new Refusal(`${name} holds ${value.length} entries; at most ${max}. Keep the ones with the largest effect and call again.`);
  return value.map((v) => (v && typeof v === 'object' ? v : {}));
}

const otherOf = (value) => (value === undefined || value === null ? [] : listOf(value, 'other', MAX_OTHER)).map((o, i) => {
  if (!textOf(o.problem)) throw new Refusal(`other ${i + 1} needs a problem.`);
  return { file: textOf(o.file), line: lineOf(o.line), problem: textOf(o.problem), severity: oneOf(o.severity, SEVERITIES, `other ${i + 1}: severity`) };
});

function filesOf(value, what, max = MAX_FILES) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) throw new Refusal(`${what} must be a list of at most ${max} paths.`);
  return value.map(textOf).filter(Boolean);
}

const RUN = {
  reportFindings(check, args) {
    const findings = listOf(args.findings, 'findings', MAX_FINDINGS).map((f, i) => {
      for (const key of ['title', 'file', 'problem', 'proposal']) if (!textOf(f[key])) throw new Refusal(`Finding ${i + 1} needs a ${key}.`);
      for (const [key, allowed] of [['check', CHECKS], ['effort', EFFORTS], ['gain', GAINS], ['helps', HELPS]]) oneOf(f[key], allowed, `Finding ${i + 1}: ${key}`);
      const question = textOf(f.question);
      if (question && !textOf(f.recommendation)) throw new Refusal(`Finding ${i + 1} asks a question and needs a recommendation.`);
      return {
        check: f.check, title: textOf(f.title).replace(/\s+/g, ' ').slice(0, MAX_TITLE), file: textOf(f.file), line: lineOf(f.line), files: filesOf(f.files, `Finding ${i + 1}: files`), problem: textOf(f.problem), proposal: textOf(f.proposal), effort: f.effort, gain: f.gain, helps: f.helps, byHand: textOf(f.byHand),
        tokens: Number.isInteger(f.tokens) && f.tokens > 0 ? f.tokens : null, question, recommendation: question ? textOf(f.recommendation) : '',
      };
    });
    return check.report({ findings, other: otherOf(args.other) });
  },
  reportResult(check, args) {
    const results = listOf(args.results, 'results', MAX_FINDINGS).map((r, i) => {
      // Never guessed: a result without it would read as skipped although the file was changed.
      if (typeof r.done !== 'boolean') throw new Refusal(`Result ${i + 1} needs done: true or false.`);
      return { id: textOf(r.id), done: r.done, note: textOf(r.note) };
    });
    if (!Array.isArray(args.files)) throw new Refusal('files must be a list: every file you changed, or an empty list.');
    return check.result({ results, files: filesOf(args.files, 'files', MAX_CHANGED), other: otherOf(args.other) });
  },
};

/** Run one check tool. Never throws. */
async function run(toolName, args, { check, log } = {}) {
  try {
    if (!Object.prototype.hasOwnProperty.call(RUN, toolName)) return fail(`Unknown tool: ${toolName}`);
    if (!check) return fail(NO_CHECK);
    const res = await RUN[toolName](check, args && typeof args === 'object' ? args : {});
    return res.ok ? ok(res.text) : fail(res.text);
  } catch (err) {
    if (err instanceof Refusal) return fail(err.message);
    if (log && typeof log.warn === 'function') log.warn(`[mcp] ${toolName} failed: ${err && err.name}`);
    return fail(FAILED);
  }
}

module.exports = { CHECK_TOOLS, CHECK_TOOL_NAMES, GAINS, HELPS, run, MAX_FINDINGS, NO_CHECK, FAILED };
