// --- The "more" menu of a project row (#964, spec 57 O3) ---
//
// What a project offers beyond the buttons in its header: Project check, Project settings, Change project path (only while
// the folder is missing) and, set apart, Archive all sessions. One menu at a time, on the terminal menu's surface and rows.
//
// The click is delegated: sidebar-events.js calls `toggleProjectMenu(project, button)`. The sidebar re-renders under an open
// menu, so the menu hangs on <body>, and an action asks for the project again instead of using the one from the click.
//
// Reaches at call time: ICONS + setIcon (lib/icons.js), sidebarProjects, remapProject, archiveProjectGroup, sidebarShortName
// (shell/sidebar-events.js), findProjectGroup + projectDisplayLabel (lib/project-name.js), openProjectCheck (views/project-check-view.js),
// window.api.openSettingsWindow.

let projectMenu = null;

/** The rows for one project; `null` is a separator, `off` says why a row cannot be used now. */
function projectMenuItems(project) {
  const nothingToArchive = !(project.sessions || []).some((s) => !s.archived);
  return [
    { id: 'check', label: 'Project check', icon: ICONS.check(14), off: project.missing ? 'The project folder is not there.' : '' },
    { id: 'settings', label: 'Project settings', icon: ICONS.gear(14) },
    ...(project.missing ? [{ id: 'remap', label: 'Change project path', icon: ICONS.upload(14) }] : []),
    null,
    { id: 'archive', label: 'Archive all sessions…', icon: ICONS.archive(14), off: nothingToArchive ? 'There is no session to archive.' : '' },
  ];
}

function runProjectMenuAction(id, projectPath) {
  if (id === 'settings') { window.api.openSettingsWindow('project', projectPath); return; }
  const project = findProjectGroup(sidebarProjects, projectPath, [sidebarProjects]);
  if (!project) return; // gone from the list while the menu was open
  if (id === 'check') openProjectCheck(projectPath, projectDisplayLabel(project.displayName, sidebarShortName(projectPath)));
  else if (id === 'remap') remapProject(project);
  else if (id === 'archive') archiveProjectGroup(project);
}

function closeProjectMenu(refocus) {
  const open = projectMenu;
  if (!open) return;
  projectMenu = null;
  document.removeEventListener('pointerdown', open.outside, true);
  document.removeEventListener('keydown', open.keys, true);
  open.menu.remove();
  open.button.setAttribute('aria-expanded', 'false');
  if (refocus) open.button.focus();
}

function toggleProjectMenu(project, button) {
  const again = projectMenu && projectMenu.button === button;
  closeProjectMenu(false);
  if (again) return;

  const projectPath = project.projectPath;
  const menu = document.createElement('div');
  menu.className = 'popover terminal-context-menu project-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'More for this project');
  for (const item of projectMenuItems(project)) {
    if (!item) {
      const sep = document.createElement('div');
      sep.className = 'popover-separator';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
      continue;
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'popover-option';
    row.setAttribute('role', 'menuitem');
    row.dataset.action = item.id;
    row.disabled = !!item.off;
    if (item.off) row.title = item.off;
    const icon = document.createElement('span');
    icon.className = 'project-menu-icon';
    icon.setAttribute('aria-hidden', 'true');
    setIcon(icon, item.icon);
    const label = document.createElement('span');
    label.textContent = item.label;
    row.append(icon, label);
    row.addEventListener('click', () => { closeProjectMenu(true); runProjectMenuAction(item.id, projectPath); });
    menu.appendChild(row);
  }
  // On the document and before anything else: while the menu is open its keys are its own, wherever the focus went.
  const keys = (e) => {
    // A dialog that opened by itself has the keys now.
    if (document.activeElement?.closest('[aria-modal="true"]')) { closeProjectMenu(false); return; }
    const rows = [...menu.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    const at = rows.indexOf(document.activeElement);
    let next = null;
    if (e.key === 'ArrowDown') next = rows[(at + 1) % rows.length];
    else if (e.key === 'ArrowUp') next = rows[at > 0 ? at - 1 : rows.length - 1];
    else if (e.key === 'Home') next = rows[0];
    else if (e.key === 'End') next = rows[rows.length - 1];
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); closeProjectMenu(true); return; }
    if (!next) return;
    e.preventDefault();
    e.stopPropagation();
    next.focus();
  };
  // Not for the button itself: its click closes the menu, and closing here first would make that click open it again.
  const outside = (e) => { if (!menu.contains(e.target) && !button.contains(e.target)) closeProjectMenu(false); };
  projectMenu = { menu, button, outside, keys };
  button.setAttribute('aria-expanded', 'true');
  document.body.appendChild(menu);
  const at = button.getBoundingClientRect();
  const size = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(at.right - size.width, window.innerWidth - size.width - 4))}px`;
  const below = at.bottom + 4;
  menu.style.top = `${below + size.height > window.innerHeight - 4 ? Math.max(4, at.top - size.height - 4) : below}px`;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', keys, true);
  menu.querySelector('[role="menuitem"]:not(:disabled)')?.focus();
}
