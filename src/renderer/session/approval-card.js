// --- The card of a tool call that waits for the user's permission (#568; its own file since #964) ---
//
// One card for every place that puts the question: the conversation view of the session (session/conversation-view.js) and the page of a
// project check (views/project-check-run.js), so that both say the same and offer the same answers. The words for a lasting allow, the
// reason and the note are the backend's; nothing here names one.
//
// Reaches at call time: renderToolUse (jsonl/jsonl-viewer.js), optional.

/**
 * `request` is the backend's `approval` question. `block` is the tool call it is about, `drawContext` what the shared renderer needs to
 * draw it. `send(value)` hands an answer over and resolves to `{ ok, error }`; `failed(text)` says that it did not arrive.
 * -> { card, give(key) }, `key` one of `once`, `session`, `project`, `refuse`; one the request does not offer does nothing.
 */
function buildApprovalCard(request, { block, drawContext, send, failed }) {
  const make = (tag, cls, text) => {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const card = make('div', 'jsonl-entry conversation-ask conversation-approval');
  // A command the user ran asks for itself; everything else is the agent's own call.
  card.appendChild(make('div', 'conversation-ask-title', request.requestedBy
    ? `Your command ${request.requestedBy} wants to run a shell line`
    : `The agent wants to run ${request.tool}`));
  // Drawn with the call it is about — the command, the diff, the content — because "allow bash?" without the command is not a question
  // anybody can answer.
  if (block && typeof renderToolUse === 'function') {
    try {
      const shown = renderToolUse(block, drawContext);
      if (shown) { shown.classList.add('conversation-approval-call'); card.appendChild(shown); }
    } catch { /* the question still stands without its picture */ }
  }
  // What the call allows that its input does not show, when the backend could say — plain text, drawn as the ask's own message line.
  if (request.message) card.appendChild(make('div', 'conversation-ask-message', request.message));
  // WHY it is asked, when the backend could say — which rule, and why nothing lasting is offered.
  if (request.reason) card.appendChild(make('div', 'conversation-ask-message conversation-approval-note', String(request.reason)));
  // WHO is asking, and what the question is worth, is the backend's to say: one runtime's approvals are an extension of this app's (a
  // convenience, not a boundary), another's are the CLI's own permission rules.
  if (request.note) card.appendChild(make('div', 'conversation-ask-message conversation-approval-note', String(request.note)));

  const actions = make('div', 'conversation-ask-actions');
  const answers = request.answers || {};
  const buttons = () => card.querySelectorAll('.conversation-ask-actions button');
  const give = (key) => {
    if (!answers[key]) return;
    for (const b of buttons()) b.disabled = true;
    Promise.resolve(send(answers[key])).catch(() => null).then((res) => {
      if (res && res.ok) return;
      for (const b of buttons()) b.disabled = false;
      failed((res && res.error) || 'The answer did not reach the session.');
    });
  };
  // "For this session" says what it allows when the backend can say it (a mode switch reaches every later call, not only this one); the
  // plain words otherwise. A lasting allow (#674) names what it allows, and its tooltip says where the rule lands and how it is taken back.
  const sessionText = typeof request.sessionLabel === 'string' && request.sessionLabel ? request.sessionLabel : 'Allow for this session';
  const projectText = typeof request.projectLabel === 'string' && request.projectLabel ? request.projectLabel : 'Always allow in this project';
  for (const [key, label] of [['once', 'Allow once'], ['session', sessionText], ['project', projectText], ['refuse', 'Refuse']]) {
    if (!answers[key]) continue;
    const b = make('button', `new-session-secondary-btn${key === 'once' ? ' conversation-ask-primary' : ''}`, label);
    b.type = 'button';
    if (key === 'project' && typeof request.projectNote === 'string' && request.projectNote) b.title = request.projectNote;
    b.dataset.give = key;
    b.addEventListener('click', () => give(key));
    actions.appendChild(b);
  }
  card.appendChild(actions);
  return { card, give };
}
