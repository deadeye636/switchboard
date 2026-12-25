// session/file-restore.js — files back to before one of the user's prompts (#924, spec 55): the button on the prompt, the
// question that says what will change, and the line that offers the undo.
//
// It knows no backend. A prompt that can be gone back to carries `restorePoint`, stamped by main; what will change, the
// restore and the undo are main's answers (`src/app/file-restore.js`). A window names a session and a prompt, never a path.
//
// Free globals, read at call time: showControlDialog, showControlMessage (dialogs/control-dialogs.js), setIcon
// (lib/icons.js), forkSessionBefore (dialogs/dialogs.js — the copy of the conversation that ends before the prompt).
//
// `createFileRestore` is built once per conversation view, with:
//   session()                       the view's session, a function because a re-key moves it
//   promptText(entry)               the words of a prompt, for the copy's input
//   notice(level, text, actions)    a line in the log; `actions` are [{ label, run }]

const RESTORE_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
const RESTORE_FILES_SHOWN = 12;

/** The rows of the question: one per file, then what else has to be known before answering. */
function restoreDetails(preview) {
  const files = Array.isArray(preview.files) ? preview.files : [];
  const rows = files.slice(0, RESTORE_FILES_SHOWN).map((f) => ({
    label: f.name,
    value: f.state === 'other' ? 'a link, left as it is'
      : f.changedSince === true ? 'changed after the session\'s last edit'
        : f.state === 'missing' ? 'not there now' : 'will change',
  }));
  if (files.length > RESTORE_FILES_SHOWN) rows.push({ label: `${files.length - RESTORE_FILES_SHOWN} more files`, value: '' });
  return rows;
}

function restoreMessage(preview) {
  const n = preview.files.length;
  const since = preview.files.filter((f) => f.changedSince === true).length;
  const parts = [
    `${n === 1 ? '1 file goes' : `${n} files go`} back to before this prompt: ${preview.insertions === 1 ? '1 line' : `${preview.insertions} lines`} added, ${preview.deletions} removed.`,
    since ? `${n === 1 ? 'It was' : since === 1 ? 'One of them was' : `${since} of them were`} changed after the session's last edit.` : '',
    'Changes you or another session made to these files since then go too. You can undo the restore afterwards.',
    'Files only a shell command or a subagent changed stay as they are.',
    preview.skipped ? `${preview.skipped === 1 ? '1 more file has' : `${preview.skipped} more files have`} no usable copy and ${preview.skipped === 1 ? 'stays' : 'stay'} as ${preview.skipped === 1 ? 'it is' : 'they are'}.` : '',
    preview.tasks ? 'A background task of this session is still running and may write to these files.' : '',
    preview.conversation && !preview.conversation.possible && preview.conversation.reason ? preview.conversation.reason : '',
  ];
  return parts.filter(Boolean).join(' ');
}

function createFileRestore({ session, promptText, notice }) {
  let open = false; // one question at a time, however often the button is pressed

  const call = async (fn) => {
    try { return (await fn()) || { ok: false, error: 'No answer.' }; } catch { return { ok: false, error: 'The files could not be restored.' }; }
  };
  const idOf = () => session().sessionId;

  // The offer is for that one restore: a line further up in the log must not undo a later one.
  function offerUndo(restoreId, text, level = 'info') {
    notice(level, text, [{ label: 'Undo restore', run: () => undo(restoreId) }]);
  }

  // -> true when the offer is used up, so its button goes.
  async function undo(restoreId) {
    let res = await call(() => window.api.agent.restoreUndo(idOf(), restoreId));
    // Asked again as long as the files keep moving: a yes is good for the list it was given to.
    while (!res.ok && Array.isArray(res.conflicts)) {
      const go = await showControlDialog({
        title: 'Undo the restore?',
        message: 'These files changed after the restore. Undoing it overwrites those changes.',
        details: res.conflicts.slice(0, RESTORE_FILES_SHOWN).map((name) => ({ label: name, value: 'changed since' })),
        confirmLabel: 'Undo anyway', cancelLabel: 'Cancel', tone: 'danger', initialFocus: 'cancel',
      });
      if (go !== true) return false;
      const { token } = res;
      res = await call(() => window.api.agent.restoreUndo(idOf(), restoreId, token));
    }
    if (!res.ok) { notice('error', res.error); return false; }
    notice('info', `The restore was undone: ${res.files === 1 ? '1 file is' : `${res.files} files are`} as before it.`);
    return !res.kept;
  }

  async function ask(entry) {
    const point = entry.restorePoint;
    let preview = await call(() => window.api.agent.restorePreview(idOf(), point));
    let lead = '';
    for (;;) {
      if (!preview.ok) { showControlMessage({ title: 'Files not restored', message: preview.error, tone: 'warning' }); return; }
      if (!preview.files.length) { showControlMessage({ title: 'Nothing to restore', message: preview.skipped ? 'The files the session edited have no usable copy from before this prompt.' : 'No file edited by the session differs from before this prompt.' }); return; }
      const withTalk = !!(preview.conversation && preview.conversation.possible);
      const answer = await showControlDialog({
        title: 'Restore files to before this prompt?',
        message: (lead ? `${lead} ` : '') + restoreMessage(preview),
        details: restoreDetails(preview),
        confirmLabel: 'Files only',
        secondaryLabel: withTalk ? 'Files and conversation' : undefined,
        cancelLabel: 'Cancel', tone: 'danger', initialFocus: 'cancel',
      });
      if (answer !== true && answer !== 'secondary') return;
      const res = await call(() => window.api.agent.restoreFiles(idOf(), point, preview.token));
      // Something moved while the question was open: asked again, about the list as it is now.
      if (!res.ok && res.changed && res.preview) { preview = res.preview; lead = res.error; continue; }
      if (!res.ok && res.unknown) { offerUndo(res.id, res.error, 'warning'); return; }
      if (!res.ok) { showControlMessage({ title: 'Files not restored', message: res.error, tone: 'warning' }); return; }
      const said = `${res.restored === 1 ? '1 file is' : `${res.restored} files are`} back to before the prompt.`
        + (res.left ? ` ${res.left} could not be put back.` : '') + (res.partly ? ' The session reported a failure.' : '');
      offerUndo(res.id, said, res.left || res.partly ? 'warning' : 'info');
      if (answer === 'secondary') await forkSessionBefore(session(), { forkAt: res.forkAt, forkFrom: res.forkFrom, text: promptText(entry) });
      return;
    }
  }

  /** The button on a prompt that can be gone back to. */
  function decorate(el, entry) {
    const b = el.ownerDocument.createElement('button');
    b.type = 'button';
    b.className = 'conversation-restore-btn';
    b.title = 'Restore files to before this prompt';
    b.setAttribute('aria-label', b.title);
    setIcon(b, RESTORE_ICON);
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (open) return;
      open = true;
      try { await ask(entry); } finally { open = false; }
    });
    el.classList.add('conversation-restorable');
    el.appendChild(b);
  }

  /** After a mount: the restore of this session that can still be undone. */
  async function offerPending() {
    const res = await call(() => window.api.agent.restorePending(idOf()));
    if (res.ok && res.restore && res.restore.files) {
      offerUndo(res.restore.id, res.restore.unknown
        ? `A restore from ${new Date(res.restore.at).toLocaleString()} was never confirmed. Copies of the files from before it are kept.`
        : `${res.restore.files === 1 ? '1 file was' : `${res.restore.files} files were`} restored to an earlier prompt on ${new Date(res.restore.at).toLocaleString()}.`);
    }
  }

  return { decorate, offerPending };
}

if (typeof module === 'object' && module.exports) module.exports = { createFileRestore, restoreDetails, restoreMessage };
