---
paths:
  - "src/renderer/views/**"
  - "src/renderer/jsonl/**"
  - "src/renderer/session/flow-view.js"
  - "src/renderer/session/timeline-view.js"
  - "src/renderer/shell/detach-window.js"
  - "src/renderer/app.js"
  - "src/renderer/panels/projects-admin.js"
  - "src/renderer/panels/variables-admin.js"
  - "src/renderer/bookmarks/bookmarks-view.js"
  - "src/renderer/shell/away-overview-view.js"
  - "src/renderer/session/conversation-view.js"
  - "src/renderer/session/streamed-entry.js"
  - "src/renderer/style.css"
---

# Panes and viewers

The rules for the whole area are in `.claude/rules/renderer.md`.

## Panes mode hosts the app's own view elements (#310, #342, #311)

In `sessionDisplayMode: panes`, a tab whose kind is not `terminal` does not build a view. `VIEW_KINDS` in
`views/panes-view.js` is the list; read it there rather than from here. **Two flavours, and mixing them up
is how the app loses its only preview panel:**

- **Singleton kinds** (`jsonl`, `plan`, `stats`, `projects`, `variables`, …) — the tab **moves
  the app's single existing element** into the pane and hands it back to the exact slot it came from on
  close. Those MUST be parked at home before a rebuild, or `replaceChildren` destroys them.
- **Instanced kinds** (`preview`, `diff`, since #311) — one instance per thing shown, built by
  `file-panel.js` (`createPanelInstance`) and keyed `<kind>:<ref>` (the session plus the file path / diff
  id, #619 — panes-view treats a ref as opaque and never takes it apart). They have **no
  home**: created with their tab, destroyed with it, so they must never go through `viewHomes` /
  `releaseViewElement` / `hideViewElement`.
- **A `diff` has no tab at all since #398.** It rides with its session's tab (`buildPane` asks
  `filePanelReviewHostFor`), because a review is read on top and answered in the terminal underneath it —
  the accept/reject buttons are the CLI's. Several reviews of one session share that surface and are
  paged, with a counter, because the bridge dispatches tool calls without awaiting the previous one. The
  obligation that comes with having no tab: **whatever takes the surface away must answer the review** —
  the session's tab close, the pane close, an answered review freeing its own surface. Every path that destroys a diff instance has to ANSWER it
  (`mcpDiffResponse(..., 'reject')`) unless the CLI already decided — otherwise its `tools/call` hangs for
  ten minutes. `docs/specs/16-panes-mode.md` §4.3 has the full rule set.
  **Over a session with a composer (an entry with `conversation`, no terminal) the review is hosted in the conversation's message area** (#913): `buildPane` appends it to `entry.conversation.reviewSlot` (`.conversation-log-wrap`) with `pane-review-above-composer`, so it ends above the composer and follows its height by layout, with no measuring. A terminal session keeps the full-pane overlay. **The slot outlives a render** (it is part of the session's container, unlike the pane body), so `buildPane` keeps only the current review in it and removes any other one; a paged-away review is re-hosted when it comes back. `disable()` strips slot-hosted reviews when panes mode ends, and the CSS is scoped to `body.display-mode-panes`.

`test/helpers/file-panel-dom.js` is the harness for that file (it had none until #311); the diff/accept
logic is testable without Electron.

**It is EVERY main-area surface, not the session-shaped ones** (#342). `#terminal-area` is the last
child of `#main` and these viewers are earlier siblings at `z-index: auto`. In grid mode they
take over by hiding `#terminal-area`; panes mode keeps that area alive on purpose
(`display: flex !important`), so DOM order decides and the pane tree paints over anything not adopted.
Projects and Variables sat behind the tree for exactly that reason while Activity worked — the only
difference was being in the table. A new main-area viewer must be added to it.

Consequences that are easy to break:

- **`views/panes-view.js` parks every hosted element at home before it rebuilds** `#terminals`.
  Anything still inside the old pane DOM is destroyed by `replaceChildren` — and these are singletons,
  so that would take the app's only preview panel with it.
- **A render that finds nothing to move moves nothing** (#998, `unchangedPanes`), so nothing may rely on a render
  re-parenting an element. What a body holds is decided in `paneContentOf` alone, which building and comparing share.
- **Closing the tab has to close the VIEW**, and there are **two routes**, the same two the viewers'
  own header buttons use: `close: 'admin'` → `closeAdminView()` for the surfaces a SIDEBAR TAB drives
  (Projects, Variables, Activity), the viewer teardown for the rest. Hiding an admin surface without
  moving the sidebar tab back leaves the sidebar asserting a view that is gone, and `hideAllViewers()`
  does not know `#variables-admin-content` at all.
- **Only a USER close may run a route.** The `MutationObserver` also fires when the app hides a
  surface to show another one; answering that with the app's close route undoes the switch — clicking
  Projects then Variables left the sidebar on `sessions` with no tab. Hence `closeTheView`.
- **A shown viewer always comes to the front, even when it already has a tab** (#618). Re-opening one
  queues a `none` → `flex` pair (`hideAllViewers()`, then its own show), and the callback reads the style
  the element has NOW, so the pair reads as visible. Gated on "has no tab yet", the click did nothing. The
  observer answers once per kind, closes before opens, and `openViewTab` focuses an existing tab in the
  pane the user put it in. **This relies on only a user action writing an inline `display` on a watched
  host** — a background refresh that did would pull focus away mid-typing. A tab that is not on top is
  hidden with the `pane-hosted-hidden` class, not with an inline `display`.
- **A second window shares this origin.** A detached window (#2) must not write the layout, the
  open-sessions restore state, or `gridViewActive` — see `docs/specs/17-detached-windows.md` §4.

## The Flow tab draws only the visible rows (#826, spec 46)

`session/flow-view.js` is the Flow tab of the timeline viewer. It reads a `FlowSnapshot` the worker built and lays it out
through `FlowLayout`; it names no backend and no format. The owner's performance rule is binding there: only the rows in view
are built (fixed 40 px rows, windowed by index), nothing is computed on scroll, the status poll runs only while the tab is on
screen, and the detail panel and the Events marks are rebuilt only when the selection or the layout changes. Its pure helpers
are exported and tested in `test/flow-view-logic.test.js`; the click test is `scripts/drive-app.js` plus `scripts/press-key.js`
for the keyboard. Spec 46 has the rest.

## The document card and its viewer own their keys only while open (#755)

`jsonl/document-card.js` draws a card for a tool result that carries a neutral `document` element, and
`jsonl/document-viewer.js` is the overlay it opens. What to keep, none of it visible in a green suite:

- **The viewer's keys sit on the overlay element, never on `document`.** Closed, nothing listens, so the composer
  cannot be shadowed by construction; open, focus is inside it and returns to what had it. A key handler moved to
  `document` "for convenience" breaks typing in the conversation. Click it both ways: keys work while it is open,
  and the composer takes them after it closes. **The one exception is an HTML document's frame** (#764): keys pressed
  there stay in the frame's own document, so the viewer listens on that document too. It is created and destroyed
  with the overlay, so nothing listens once the viewer is closed.
- **A thumbnail gets its `src` when it scrolls into view**, and the page data stays in the result the entry already
  holds. Do not copy the pages into a second structure or set `src` up front: a long log would decode every page.
  The card reads no backend and no tool name, only the element and the image blocks (reflex 5).
- **A Markdown, HTML or page-less PDF card reads its file on the click, never on draw** (#764, #781). The owner wanted
  no preview ahead of time; a read per drawn card would also put a file read behind every scroll through a long log.
  A PDF is drawn by the preview tab's `renderPdfInto`, loaded through `window.loadPdfBundle` — never a second pdf.js.
  **The one exception is the page-less PDF's thumbnail** (#782, `documentPdfThumbnails`, default on): read when the
  card scrolls into view, one at a time, cached per session and path. It is the owner's choice and a setting; do not
  widen it to another kind without asking.

Spec 33 has the rest.

## A streamed turn is drawn by a second path that must give the same DOM (#1000)

`session/streamed-entry.js` draws the turn being streamed: finished Markdown blocks keep their nodes, only the end is built
again. A change to how `renderJsonlEntry` draws a text or a content block (`jsonl/jsonl-viewer.js`), or a new option for
`marked` or DOMPurify there, has to hold in it too; `test/streamed-entry.test.js` compares both at every growth step, so
a new kind of text goes into its list. What decides that a block is settled is argued in the file. When and how often it is drawn is `drawPartial` in `session/conversation-view.js`
(spec 11).

## A transcript image path loads a LOCAL file or nothing (#77)

The history viewer draws `[Image: source: <path>]` as an `<img>` with a `file://` source
(`src/renderer/jsonl/jsonl-viewer.js`). The transcript is agent-written, so the path is checked first: an image
extension, no `..`, and an absolute local path — a POSIX path with **exactly one** leading slash, or a drive
letter with **one** separator. A second leading slash or backslash (`//host/x.png`, `/\host\x.png`) is a UNC path
on Windows and would load from a network share; that loophole was open until CodeQL alert 18. Anything that fails
the check is drawn as plain text. Loosening the check means an agent's text can make the app fetch from any host.
