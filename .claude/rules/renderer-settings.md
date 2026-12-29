---
paths:
  - "src/renderer/panels/**"
  - "src/renderer/settings.html"
  - "src/renderer/lib/model-choices.js"
  - "src/app/windows.js"
---

# The settings screen

The rules for the whole area are in `.claude/rules/renderer.md`.

## The settings screen: grouped by subject, counted, and closed by default (#471, #472)

Three things there are decisions rather than styling, and each is the kind a later change undoes without
noticing.

- **A category is a subject, and its name says which.** `settings-global-html.js` holds one
  `<section class="settings-cat" data-cat="…">` per category and a nav button per section; the nav
  switching is generic, so adding a category is those two. A field goes where its subject is — the reason
  this rule exists is that Terminal accumulated documents, editor settings and secrets under a heading
  that sounded plausible, and held 26 fields when the screen said 10.
- **Both scopes have the nav since #490**, and one function wires it (`wireTwoPane` in
  `settings-panel.js`). It queries `.settings-nav-item` / `.settings-cat` on every use and delegates the
  clicks, because the project scope grows an entry and a pane **per backend** after main has answered —
  a list captured at wiring time leaves every one of those dead. The project nav's BACKENDS group is
  built by `addBackendNav` from what `backendsPanel.mount` reports (`onBackendPanes`), never written down.
- **The counts beside the names are counted** — `settings-panel.js` fills them from each section's
  `.settings-field` elements after the markup is in. Do not write a number into the markup; the ones that
  were there had been wrong for a while. A category another module fills in later counts nothing and
  shows nothing. `data-count-own="1"` opts an entry out: a project's backend shows how many launch options
  it **overrides**, because every backend has the same fields and that is the question the screen answers.
- **A field's text is one short line; the rest sits behind the "?" toggle** (`.settings-help` / `.settings-more`, `bindHelp`
  in `src/renderer/lib/model-choices.js`). Do not write a paragraph under a label; `test/settings-short-text.test.js`
  refuses it (spec 26, #919).
- **A backend's resources are read when its pane is SHOWN, never before.** A filesystem walk per backend
  before anyone has looked is what the closed disclosures avoided until #490, and the pane keeps that
  promise a different way: `showCat` fires `settings-cat-shown`, the pane opens its own disclosure, and
  `bindLazyResources` fetches on `toggle`. One backend's walk, never every backend's. No remembered state,
  so two people looking at one project see one screen.
  **The search is the hole in that** and it is guarded, not assumed: `applyGlobalSearch` force-opens every
  `details.settings-adv` so a hit inside one is visible, and `.backend-resources` is a `settings-adv`, so the
  first keystroke would have opened all of them and walked the filesystem once per backend. It now force-opens
  a resources disclosure only when `dataset.loaded === '1'` — one already read has nothing left to pay, one
  nobody has opened stays closed and is not searched. Any future "open everything" over the settings DOM has
  to answer this same question.
- **The Plugins group is one module in both windows (#803, spec 40).** `panels/settings-plugins.js` writes its nav
  head, its sections and its wiring; `panels/plugins-views.js` draws Plugins, Apps and Skills, and
  `panels/settings-external-mcp.js` the MCPs and the Marketplace, all over `panels/plugins-kit.js` so the list-to-detail
  behaviour cannot drift. Agents, Commands and Rules (#823, `plugins-agents`, `plugins-commands`, `plugins-rules`) are
  `panels/plugins-resources.js` over `pluginsViews.mountItemView`, the Skills page's own builder with another door, so the
  editor, the conflict UI, New and Delete exist once. Category ids: `plugins-plugins`, `plugins-apps`, `plugins-skills`, `mcp-addons`
  (Marketplace, the #790 id kept), and for MCPs `mcp` in a project window, `plugins-mcps` in the global one. A deep link
  `{ cat }` must name one of `SETTINGS_SEED_CATS` in `src/app/windows.js`; `test/settings-plugins.test.js` compares that
  list with the renderer's both ways, so a new view id goes in both.
  - **Instructions (#823, `instructions`) is NOT in this group**: its own nav item and `panels/settings-instructions.js`, the same
    `mountItemView` with the instruction doors (spec 44). The id is in `SEED_CATS` like the others.
  - **The views read on their first `settings-cat-shown`, never at bind** (`pluginsViews.bindLazy`). Their nav badge
    is `data-count-own`, the view's row count once it has read; a new view follows both rules.
  - **A view can hold unsaved work, so anything that drops the screen asks `pluginsMayLeave` first** — Cancel, Save,
    Apply, Hide, Remove, the search, both hand-offs. A new action that rebuilds, closes or replaces the window joins
    that list. `leave()` reaches every kit view through `pluginsKit.viewsIn(body)`, never a list of names.
- **The Marketplace's PATH check and project list run on the category's first `settings-cat-shown`** (#790, spec 38), when the catalog has entries (none since #977), and so does the registry's first page, always,
  so `bindAddons` is bound before anything can show the category (in the global window before `wireTwoPane()`, in a
  project window inside `settingsPlugins.bind`). Its "Add to project" in the global window hands a catalog id through
  the URL as `addon`; settings-window.js turns it into `window.__SETTINGS_SEED__`, and the project branch takes and
  clears it once, so Apply's rebuild (no reload) does not reopen the form. In a project window it opens that window's
  own Add form instead (E9).
- **An action that takes the screen's SUBJECT away closes the screen (#565).** Hide Project and Remove
  Project are the two; `closeAfterProjectAction` flashes the pressed button and calls
  `closeSettingsViewer`. Neither staying nor going "back to the project list" is on the table: every field
  writes to `project:<path>` and every BACKENDS entry describes a project that has just left the list, and
  the scope is settled once from the URL while the window loads (`settings-window.js`), so this window
  holds no list to land on.
- **This panel runs in `settings.html` and nowhere else.** `#placeholder`, `#terminal-area` and the
  viewers belong to index.html, and the panel stopped being an overlay in that page at #365 — which is why
  `openSettingsViewer`'s hide loop is null-safe. The close path was not, so Remove Project hid the viewer
  and then threw on the null: an empty window, no confirmation, no error, and the reason #566 looked like
  nothing at all had happened. **`toast` is not here either** — it lives in app.js, so
  `typeof toast === 'function'` is quietly false and anything reported through it reaches nobody. Say it
  with `showControlMessage`, which both windows load.
