// What the documentation tools can search, in words (#973, #996, spec 59): numbers and flags from main in, text out.
// Two pages load it: the project's settings page (settings.html) and the conversation view's session line (index.html).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  function docsStatusText(res) {
    if (!res || !res.ok || typeof res.files !== 'number') return (res && res.text) || 'The documentation could not be read.';
    const notes = res.notes || {};
    const named = notes.folders || {};
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const reasons = [['tooLarge', 'over the size limit'], ['overTotal', 'over the total size limit'], ['overFiles', 'over the file limit']]
      .filter(([key]) => notes[key] > 0);
    const out = reasons.reduce((n, [key]) => n + notes[key], 0);
    const also = (notes.unreadable > 0 ? ` ${notes.unreadable} could not be read.` : '')
      + (notes.reposLeftOut > 0 ? ` ${count(notes.reposLeftOut, 'repository', 'repositories')} inside the folder left out.` : '');
    const folders = (named.read > 0 ? ` ${count(named.files, 'file is', 'files are')} from ${count(named.read, 'named folder', 'named folders')}.` : '')
      + (named.missing > 0 ? ` ${count(named.missing, 'named folder is', 'named folders are')} missing.` : '')
      + (named.refused > 0 ? ` ${count(named.refused, 'named folder is', 'named folders are')} not read: a link, or not inside the project.` : '')
      + (named.cut > 0 ? ` ${count(named.cut, 'named folder is', 'named folders are')} cut: not everything in it is searched.` : '')
      + (notes.excluded > 0 ? ` ${count(notes.excluded, 'folder is', 'folders are')} excluded.` : '');
    const cut = also + (notes.sectionsCut ? ' Not every section is searched.' : '') + (notes.listCut ? ' The folder was not walked completely.' : '') + folders;
    // "No documentation files" only when nothing was left unlooked at.
    if (!res.files && !out) {
      return notes.unreadable > 0 || notes.reposLeftOut > 0 || notes.listCut || named.missing > 0 || named.refused > 0 || named.cut > 0 || notes.excluded > 0
        ? `No documentation file can be searched.${cut}` : `This project has no documentation files.${folders}`;
    }
    const why = reasons.length === 1 ? reasons[0][1] : reasons.map(([key, words]) => `${notes[key]} ${words}`).join(', ');
    return `${count(res.files, 'documentation file', 'documentation files')} can be searched${out ? `, ${out} left out (${why})` : ''}.${cut}`;
  }

  // Whether something is not searched that could be expected to be: left out, unreadable, cut, or the read failed.
  function docsStatusWarns(res) {
    if (!res || !res.ok || typeof res.files !== 'number') return true;
    const notes = res.notes || {};
    const named = notes.folders || {};
    return [notes.tooLarge, notes.overTotal, notes.overFiles, notes.unreadable, notes.reposLeftOut, named.missing, named.refused, named.cut]
      .some((n) => n > 0) || !!notes.sectionsCut || !!notes.listCut;
  }

  return { docsStatusText, docsStatusWarns };
});
