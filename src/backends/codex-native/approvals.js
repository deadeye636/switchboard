// backends/codex-native/approvals.js — what Codex asks, as the cards the conversation view draws (#734, spec 49 T9).
//
// Codex asks by sending a REQUEST of its own and waits for the answer to it, so every one has to be answered: the ones in
// `HANDLERS` become a card, everything else is answered with an error (`refusal`). Each handler says what to ask (`ask`)
// and what the user's answer becomes on the wire (`answer`); an answer that is no yes is a no.
//
// Who may say yes is Codex' business: it asks under its own approval policy and sandbox, and remembers "for this session"
// itself. The app keeps no memory of these answers.
'use strict';

const NOTE = 'Codex asks this under its own approval policy, as it would in a terminal.';
const ACCEPT = 'accept';
const ACCEPT_SESSION = 'acceptForSession';
const DECLINE = 'decline';

const lines = (...parts) => parts.filter(Boolean).join('\n');
// Text of somebody else's. Its further lines are indented, so none of them can pass for a line of ours.
const theirs = (text) => String(text).replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, '\n    ');
const labelled = (label, text) => (text ? `${theirs(label)}: ${theirs(text)}` : '');
// A name out of somebody else's hands is looked up among an object's own.
const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);
const valueOf = (answer) => (answer && !answer.cancelled ? answer.value : undefined);

// --- Approvals ---

// `session` is what "for this session" allows, or '' where it is not offered. Codex remembers the very command or the very
// files it asked about (measured for files: the next one is asked again), so the button says so.
function approval(tool, p, { message, session }) {
  return {
    kind: 'approval',
    tool,
    toolCallId: p.itemId || '',
    requestedBy: '',
    message,
    note: NOTE,
    answers: { once: ACCEPT, ...(session ? { session: ACCEPT_SESSION } : {}), refuse: DECLINE },
    ...(session ? { sessionLabel: session } : {}),
    ...(p.reason ? { reason: theirs(p.reason) } : {}),
  };
}

function decisionOf(ask, answer) {
  const value = valueOf(answer);
  const offered = Object.values(ask.answers || {});
  return { decision: offered.includes(value) ? value : DECLINE };
}

// What a set of permissions reaches, one line each. A path may be a string or an object that names one.
function permissionLines(permissions) {
  const { fileSystem, network } = permissions || {};
  const name = (p) => (typeof p === 'string' ? p : JSON.stringify(p));
  const fs = fileSystem || {};
  return lines(
    ...(fs.read || []).map(p => labelled('Read', name(p))),
    ...(fs.write || []).map(p => labelled('Write', name(p))),
    ...(fs.entries || []).map(e => labelled(e.access === 'write' ? 'Write' : e.access === 'read' ? 'Read' : `Access (${e.access})`, name(e.path))),
    network && network.enabled ? 'Network access' : '',
  );
}

// Does a set of permissions hold anything the lines above do not say? Such a set is refused as a whole: granted without the
// part nobody knows, it could reach further than it was asked for.
const KNOWN = { fileSystem: ['read', 'write', 'entries', 'globScanMaxDepth'], network: ['enabled'] };
function unsaid(permissions) {
  const entries = (permissions && permissions.fileSystem && permissions.fileSystem.entries) || [];
  if (!Array.isArray(entries) || entries.some(e => !e || !e.path || Object.keys(e).some(k => k !== 'access' && k !== 'path'))) return true;
  return Object.entries(permissions || {}).some(([part, value]) => value !== null && value !== undefined
    && (!own(KNOWN, part) || typeof value !== 'object' || Object.entries(value).some(([k, v]) => v !== null && v !== undefined && !KNOWN[part].includes(k))));
}

const command = {
  ask(p) {
    // The card draws the command as it was asked for; this is the line that runs, and where, which is what is approved.
    const network = p.networkApprovalContext;
    const offered = p.availableDecisions;
    // For a connection or for typing into a running command, what "for this session" would reach was not measured.
    const plain = !network && p.kind !== 'writeStdin';
    // Nobody can allow what they are not shown.
    if ((!p.command && !network) || unsaid(p.additionalPermissions)) return null;
    return approval('Bash', p, {
      message: lines(
        p.kind === 'writeStdin' ? 'Types into a command that is already running.' : '',
        network ? labelled('Connects to', `${network.protocol}://${network.host}`) : '',
        permissionLines(p.additionalPermissions),
        labelled('In', p.cwd),
        labelled('Runs', p.command),
      ),
      session: plain && (!Array.isArray(offered) || offered.includes(ACCEPT_SESSION)) ? 'Allow this command for this session' : '',
    });
  },
  answer: decisionOf,
};

const DIFF_CAP = 4000;
const shortened = (text) => { const t = String(text || ''); return t.length > DIFF_CAP ? `${t.slice(0, DIFF_CAP)}\n(${t.length - DIFF_CAP} more characters)` : t; };
const CHANGES = { add: 'Add', delete: 'Delete', update: 'Change' };

const patch = {
  // `item` is the patch being asked about. The card draws the file it finds under the item's id, the first one and with the
  // end of its path, so every file is named here in full.
  ask(p, { item, foreign }) {
    const changes = (item && item.changes) || [];
    // Nobody can allow what they are not shown.
    if (!changes.length) return null;
    return approval('Edit', p, {
      message: lines(
        labelled('For this session, also allows writing anywhere in', p.grantRoot),
        ...changes.map(c => labelled(own(CHANGES, c.kind && c.kind.type) || 'Change', c.kind && c.kind.move_path ? `${c.path} → ${c.kind.move_path}` : c.path)),
        // An agent's patch is not drawn in this conversation, so what it changes is here.
        ...(foreign ? changes.map(c => labelled(c.path, shortened(c.diff))) : []),
      ),
      session: p.grantRoot ? `Allow writing in ${theirs(p.grantRoot)} for this session` : changes.length > 1 ? 'Allow these files for this session' : 'Allow this file for this session',
    });
  },
  answer: decisionOf,
};

const ALLOW_TURN = 'Allow for this turn';
const ALLOW_SESSION = 'Allow for this session';
const REFUSE = 'Refuse';

const permissions = {
  ask(p) {
    const asked = permissionLines(p.permissions);
    // Nobody can allow what they are not shown.
    if (!asked || unsaid(p.permissions)) return null;
    return {
      method: 'select',
      title: 'Codex asks for more permissions',
      message: lines(asked, labelled('In', p.cwd), labelled('Reason', p.reason)),
      options: [ALLOW_TURN, ALLOW_SESSION, REFUSE],
      permissions: p.permissions,
    };
  },
  answer(ask, answer) {
    const value = valueOf(answer);
    if (value !== ALLOW_TURN && value !== ALLOW_SESSION) return { permissions: {} };
    return { permissions: ask.permissions, scope: value === ALLOW_SESSION ? 'session' : 'turn' };
  },
};

// --- Questions ---

const questionsAsk = (questions) => ({ kind: 'questions', method: 'select', title: '', message: '', options: [], asksUser: true, questions });

const userInput = {
  ask(p) {
    const asked = (p.questions || []).filter(q => q && q.question);
    if (!asked.length) return null;
    // A secret is typed into a masked field, which only the card for a single answer has.
    if (asked.length > 1 && asked.some(q => q.isSecret)) return null;
    if (asked[0].isSecret) {
      return { method: 'input', secret: true, title: asked[0].header || 'Codex is asking', message: asked[0].question, options: [], asksUser: true, questionId: asked[0].id };
    }
    // The card gives the answers back by the question's text, so no two may have the same.
    const texts = new Set();
    const unique = (text) => { let t = text; for (let n = 2; texts.has(t); n++) t = `${text} (${n})`; texts.add(t); return t; };
    return questionsAsk(asked.map(q => ({
      id: q.id,
      question: unique(q.question),
      header: q.header || '',
      options: (q.options || []).map(o => ({ label: o.label, description: o.description || '' })),
      multiSelect: false,
    })));
  },
  answer(ask, answer) {
    const answers = {};
    if (ask.questionId) {
      if (valueOf(answer)) answers[ask.questionId] = { answers: [String(answer.value)] };
      return { answers };
    }
    if (!answer || answer.cancelled) return { answers };
    const given = answer.answers || {};
    const notes = answer.notes || {};
    for (const q of ask.questions) {
      const said = [own(given, q.question), own(notes, q.question)].filter(t => typeof t === 'string' && t);
      if (said.length) answers[q.id] = { answers: said };
    }
    // "Chat about this": what the user wrote instead of answering goes where an answer was expected.
    if (answer.chat) {
      const first = ask.questions[0].id;
      answers[first] = { answers: [...(answers[first] ? answers[first].answers : []), answer.chat] };
    }
    return { answers };
  },
};

// --- A tool server asking (MCP elicitation) ---

// Codex asks for the use of a server's tool this way too (measured): a form without fields, with the tool and what it is
// called with in `_meta`. That is an approval. A server's own question is a yes or a no, or a page to open. A form with
// fields has no card that takes every kind of them, and a wrong guess would answer in the user's name, so it is declined.
const emptyForm = (s) => !!s && typeof s === 'object' && !!s.properties && typeof s.properties === 'object' && !Object.keys(s.properties).length
  && !(Array.isArray(s.required) && s.required.length);

const elicitation = {
  ask(p) {
    const meta = p._meta && typeof p._meta === 'object' ? p._meta : {};
    if (p.mode === 'url') {
      if (!/^https?:\/\//i.test(p.url || '')) return null;
      return { method: 'confirm', title: `${p.serverName} asks you to open a page`, message: lines(labelled('Page', p.url), labelled('Message', p.message)), link: { url: p.url, label: 'Open the page' } };
    }
    if (p.mode !== 'form' || !emptyForm(p.requestedSchema)) return null;
    if (meta.codex_approval_kind === 'mcp_tool_call' && meta.tool_name) {
      const params = meta.tool_params;
      const given = params && typeof params === 'object' ? Object.entries(params) : params === undefined || params === null ? [] : [['Arguments', params]];
      return approval(`${meta.tool_name} of ${p.serverName}`, {}, {
        // The question itself too: the rest is what `_meta` makes of it.
        message: lines(labelled('Question', p.message), ...given.map(([key, value]) => labelled(key, value && typeof value === 'string' ? value : JSON.stringify(value))), labelled('What it does', meta.tool_description)),
        session: '',
      });
    }
    return { method: 'confirm', title: `${p.serverName} asks`, message: theirs(p.message || '') };
  },
  answer(ask, answer) {
    if (!answer || answer.cancelled) return { action: 'cancel' };
    const yes = ask.kind === 'approval' ? answer.value === ACCEPT : answer.confirmed === true;
    // A tool call's decline with `content: null` is the shape measured to end the call (spec 49, "Measured (T12)").
    if (!yes) return ask.kind === 'approval' ? { action: 'decline', content: null } : { action: 'decline' };
    return ask.link ? { action: 'accept' } : { action: 'accept', content: {} };
  },
};

// --- All of them ---

const HANDLERS = {
  'item/commandExecution/requestApproval': command,
  'item/fileChange/requestApproval': patch,
  'item/permissions/requestApproval': permissions,
  'item/tool/requestUserInput': userInput,
  'mcpServer/elicitation/request': elicitation,
};

// The requests of every Codex the backend was checked with that get an error: a login and an attestation the app has no
// part in, tools it does not offer, a clock Codex has itself, and the approvals of a protocol it does not speak.
const REFUSED = ['account/chatgptAuthTokens/refresh', 'attestation/generate', 'item/tool/call', 'currentTime/read', 'applyPatchApproval', 'execCommandApproval'];

/**
 * A request of Codex' as the question to put to the user, or null when there is none to put: not one of ours, or one
 * whose shape no card can draw. `item` is the call it is about, where that is known, and `foreign` says that it comes
 * from an agent Codex started rather than from this session.
 */
function askFor(msg, { item = null, foreign = false } = {}) {
  const handler = own(HANDLERS, msg.method);
  const p = msg.params || {};
  // Part of a request is whatever a server wrote into it. One that cannot be read is one no card can draw.
  try {
    const ask = handler ? handler.ask(p, { item, foreign }) : null;
    if (!ask) return null;
    return {
      title: '',
      options: [],
      method: 'select',
      ...ask,
      ...(foreign ? ofAgent(ask) : {}),
      // What belongs to no turn does not end with one.
      ...(p.turnId === null || p.turnId === undefined ? { lasting: true } : {}),
      id: askId(msg.id),
      requestId: msg.id,
      requestMethod: msg.method,
    };
  } catch { return null; }
}

/** The id the view and the core know a question by, a string: Codex' own may be a number, and it wants that one back. */
const askId = (id) => JSON.stringify(id);

// A question of an agent Codex started says so where its card has a line for it. It is not about this session's turn, so it
// stays when that ends.
const OF_AGENT = 'Asked by an agent Codex started.';
function ofAgent(ask) {
  if (ask.kind !== 'questions') return { message: lines(OF_AGENT, ask.message), lasting: true };
  return { lasting: true, questions: ask.questions.map((q, i) => (i ? q : { ...q, question: `${OF_AGENT} ${q.question}` })) };
}

// What says no to each of them, in its own words.
const NO = {
  'item/commandExecution/requestApproval': { decision: DECLINE },
  'item/fileChange/requestApproval': { decision: DECLINE },
  'item/permissions/requestApproval': { permissions: {} },
  'item/tool/requestUserInput': { answers: {} },
  'mcpServer/elicitation/request': { action: 'decline' },
};

/** The line that answers a question. */
function answerLine(ask, answer) {
  let result = null;
  try { result = HANDLERS[ask.requestMethod].answer(ask, answer); } catch { result = NO[ask.requestMethod]; }
  return { id: ask.requestId, result };
}

/** The line for a request no card was drawn for: a no, or an error where there is nothing to say no to. */
function refusal(msg) {
  const no = own(NO, msg.method);
  return no ? { id: msg.id, result: no } : { id: msg.id, error: { code: -32601, message: 'Switchboard does not support this request.' } };
}

/** What the user is told about a request that was answered for them, or null where it is nothing to them. */
function refusalNotice(msg) {
  const server = msg.params && msg.params.serverName;
  if (msg.method === 'mcpServer/elicitation/request') return `${server || 'A tool server'} asked for something this view cannot show. It was declined.`;
  if (own(NO, msg.method)) return 'Codex asked for something this view cannot show. It was declined.';
  return null;
}

module.exports = { askFor, askId, answerLine, refusal, refusalNotice, ASKED: Object.keys(HANDLERS), REFUSED };
