---
paths:
  - "src/renderer/terminal/**"
  - "src/renderer/session/session-sidebar.js"
  - "src/renderer/shell/terminal-pressure.js"
  - "src/renderer/views/panes-view.js"
  - "src/renderer/views/grid-view.js"
  - "src/shared/terminal-queries.js"
  - "src/renderer/app.js"
  - "src/renderer/shell/shortcuts.js"
  - "src/renderer/style.css"
---

# The terminal in the renderer

The rules for the whole area are in `.claude/rules/renderer.md`.

## The session sidebar is part of the terminal's container (#817)

`session/session-sidebar.js`, spec 43. It is a child of `.terminal-container`, so three things follow.

- **Room comes from padding, not from the box.** FitAddon subtracts `.xterm`'s own padding, so the open sidebar is that
  padding (`.xterm-viewport` gets the same inset) and `safeFit` needs no change. The container keeps its size, so
  `scheduleObservedRefit` sees nothing to do: a change of width refits through `fitAndScroll`.
- **A handler on the container sees clicks in the sidebar.** Right click, mouse release and wheel each return early on
  `.closest('.session-sidebar')`. A new handler on the container makes the same check, or a click in the sidebar acts on
  the session.
- **Anything anchored to the container's right edge moves with it** while `.sidebar-open`, as the background list and the
  search bar do.

## A working backend is the control, not the thing to normalize away

When a request says a terminal interaction already works in one backend, write the behaviour matrix
**before** changing shared xterm handling: one row per backend, current owner (TUI/PTY vs xterm), desired
owner, and evidence. The working row is the regression control and must still work after the change.

Bare terminal keys are application input unless a backend descriptor explicitly gives them to
Switchboard. Never intercept an unmodified key globally because another TUI does not use it; full-screen
TUIs own history, overlays, lists and user-customizable bindings that xterm cannot see. Build the neutral
descriptor seam first, then declare every backend's answer. Unknown answers fall through to the PTY.

Verification must prove both directions: for a PTY-owned key, no `preventDefault`, no xterm scroll and the
key reaches the TUI; for an xterm-owned key, the PTY receives nothing. A source-regex test is only a wiring
guard, not that behaviour test. Live-check the previously working backend as well as the backend that
motivated the change — testing only the new success path is how a regression gets called consistency.

**PIN THE ANSWER PER BACKEND, or the next change will move the ones it was not aimed at.** This went
wrong twice in opposite directions on the same keys: once by giving every backend to xterm (which took
the key from the only backend that already worked), once by giving every backend to the PTY (which left
the two backends the request was actually about with a key that does nothing). Both passed their tests,
because both tests asserted the shared branch rather than each backend's outcome.

`PAGE_KEY_TARGETS` in `test/terminal-page-scroll.test.js` is the shape that stops it: one entry per
backend, so changing any backend's behaviour fails by name and has to be spelled out. A per-backend
capability gets that table; a blanket assertion over all backends (`for (…) assert.equal(x, 'pty')`) is
the same defect written as a test — it passes precisely when everything was moved together.

**And do not fill such a table from a CLI's documentation.** Every wrong entry in both rounds came from
reading a keymap; every correct one came from pressing the key in a live session and watching both
directions. Where a backend was not measured, leave it on the value it already had and say so — an
unmeasured backend is out of scope, not a default to guess at.

**A descriptor declares what its CLI does with the key; it cannot declare which RENDERER that CLI is
running** (#558). Claude has two — classic draws inline on the normal buffer, so the conversation is
xterm's scrollback; fullscreen draws on the alternate screen, where the conversation is the CLI's and
PageUp/PageDown are its own documented half-screen scroll. And it moves between them **by itself**:
after two fullscreen sessions fail to start it switches that machine to classic until the CLI is updated
or told otherwise. Measured on one machine on one afternoon: four long-running sessions on `normal` with
226-2470 lines of scrollback, a fresh one on `alternate` with `baseY: 0`.

**And this app was causing some of those failed starts** (#560). A fullscreen session counts as started
only once it has drawn a frame and survived; a fresh spawn used to arm the reattach path's redraw nudge
too, so the CLI met three geometry changes inside its first 150 ms while drawing that frame. It no longer
does — `.claude/rules/main-process-terminal.md` carries the rule and `test/spawn-first-resize.test.js` the guard,
and the remaining half (four CLIs plus a cold scan starving the first frame) was **#567**, now
closed: the scan's writes stream a folder at a time, and an ordinary launch is gated by folder (#589). It belongs in
this file because the symptom lands in this file's territory: nothing in the renderer is wrong when a
user's conversation suddenly appears in xterm's scrollback and the page keys change meaning.

So a `viewport` declaration alone is wrong for whichever half is on the alternate screen, and wrong in
the expensive direction: `scrollPages()` moves nothing there, and the key that IS that user's only way
to page their conversation never reaches the CLI. That is #410's mistake in a new disguise. The routing
therefore asks `buffer.active.type` at the press, and a key whose conversation is not ours falls back to
the application — the same default an unknown declaration gets, for the same reason. **Read it live**:
the buffer can switch partway through a CLI's start, so a value captured at mount describes the startup
screen.

## WebGL is decided per MODE, and the three answers differ

Each terminal that runs the WebGL renderer holds its own GL context; they all share one glyph atlas.
Three layouts, three policies, and the reason they differ is measured, not assumed. Tabs mode itself is retired (#357); its row is what a single visible terminal does now:

**One live GL renderer whenever more than one terminal is on screen.** That is the rule in every mode,
arrived at twice from opposite directions:

| Mode | Policy | Why |
|---|---|---|
| single view | every open terminal keeps its context | only one is *visible*; a reveal heals whatever a sibling did to the atlas meanwhile (`forceRepaint`, #118 — and read what it heals with, below). **Nothing bounds the count** — see below |
| **panes** | **WebGL only while ONE terminal is visible; two or more panes → every terminal on DOM**, never a mix | two visible terminals have no reveal moment, so the one nobody touched keeps the holes. All-or-nothing because a split renderer is a split *cell metric* — at dpr 2, 8.000 px under WebGL against 8.2065 px under DOM (#320) |
| grid | only the focused card | same reason, reached first (#140) |

**The LRU cap does NOT bound the live count, and this file used to say it did** (#352). `lruEvictOne`
skips everything active, everything with a live PTY and everything not already `closed` — which is
every session a user actually has open. Measured: `open 22 · webgl 22 · lruCap 12 · lruLen 22 ·
closed 0 · canvases 45`. So with one terminal visible the context count is whatever the user opens, and
past roughly 32 Chromium starts killing contexts. Two or more visible panes are saved by the two-visible rule;
one pane is not, because at `visible <= 1` every mounted tab gets a context. Do not reason from the cap until something makes it true.

**#320 is the cautionary tale.** It doubted the atlas, measured two WebGL terminals under a flood of
18 000 codepoints, saw no corruption, and gave every pane a context. Daily use disproved it within
hours: two panes rendering *alternately over minutes* drop glyphs, which a burst through both at once
never reproduces. The context-churn fix from that issue was right and stays; the conclusion drawn from
the bench was not.

Three things that are easy to undo by accident:

- **Never load WebGL from a view path in a layout that decides the renderer.** `showSession`'s panes branch used to, and
  in an all-DOM layout that created a context per click for the policy to dispose a microtask later — the churn #140
  actually died of. There the layout decides and a reveal only repaints. Its single-view branch still calls
  `restoreTerminalWebgl`, because nothing else decides there.
- **A refused load must roll back.** If one pane's load refuses (setting off, WebGL given up after
  repeated losses), the panes that got a context give it back. Half-applied is the split the policy
  exists to prevent.
- **`loadTerminalWebgl` is idempotent, and `disposeWebglAddon` runs even with no addon** — the
  context-loss handler drops the reference without touching the DOM, and the orphaned canvases sit on
  top of the DOM renderer's rows as an opaque layer (#309's shape).
- **A reveal heals by rebuilding ITS OWN model, and wipes the shared atlas only when that atlas
  restructured (#525).** `terminal.refresh()` alone heals nothing across terminals: `_updateModel` skips
  every cell whose code, fg, bg and ext are unchanged, so a repaint of an unchanged screen looks nothing
  up again. What heals is `_clearModel(true)` — reached through the renderer's public `clear()`, or as a
  side effect of `clearTextureAtlas()`. Only the second one is shared, and it is what a merge or a new
  page needs, because then the coordinates everyone holds have actually moved (`_mergePages` rewrites
  them, `_deletePage` shifts `texturePage`). Wiping on every reveal is what made #525: `AtlasPage.clear()`
  resets the canvas and row layout but never the page's `glyphs` array, so each re-rasterised glyph is
  appended and the old one is kept — 1403 entries for one clear of a 58-row terminal, 219 063 entries and
  ~65 MB in a day. `atlasStructure` (page count plus each page's canvas size) is the local stand-in for
  upstream's `_pageLayoutVersion` — which is on master and the 0.20.0-beta line, so a consumer on stable
  0.19.0 cannot reach it. **The stand-in is weaker than the original in one specific way**, and that is
  what makes the model rebuild load-bearing rather than optional: upstream bumps its version inside
  `clearTexture()` too, so a sibling's wipe reaches every renderer, while a structural signature cannot
  see a wipe at all — nothing moved. Delete the non-wiping branch's `renderer.clear()` as "redundant" and
  #118 comes back. **And do not put `page.version` in that signature** — this xterm bumps it per glyph
  added, so it would gate nothing.
- **Every renderer switch re-fits, `suspendTerminalWebgl` included (#322).** The two renderers do not
  agree on a cell (8.2065 px against 8.000 px at dpr 2, xterm.js#6015), so a terminal demoted to DOM
  keeps a stale fit and clips its bottom row — the #81 family. Load re-fits, the context-loss handler
  re-fits, and suspend now re-fits on a deferred frame like it does. Do not hand that back to a
  caller: panes mode looked covered only because `render()` calls `refitVisible()` right after the
  policy, which `focusPane` does not.

## PTY bytes are written on a settle, not on the next frame (#81, #513)

`terminal-manager.js`'s `scheduleFlush` decides when the buffered PTY chunks reach `terminal.write()`,
and its shape is load-bearing in a way that looks like pointless latency:

- **A pending flush is REPLACED by the next chunk, not left to fire.** ConPTY hands a TUI's redraw over
  in small reads — measured at 5-56 bytes, a *median* of 14 ms apart — and cuts the redraw across them.
  Flushing on the very next animation frame wrote the first read alone, so a CLI that parks its cursor
  at the viewport origin before the correcting read arrives had that origin painted for one frame: a
  cursor visibly flickering between the prompt and the redraw position (#513).
- **Three ordinary bounds, and all three matter.** The floor is the ~30 fps cap (#81); `FLUSH_SETTLE_MS` is how
  long a still-receiving buffer waits; the ceiling is one interval past the buffer's FIRST chunk, and it
  is what keeps a continuously streaming session on its old cadence instead of waiting forever on its own
  steady arrival of data. Remove the ceiling and streaming stalls; remove the settle and #513 returns.
- **One structural state gets a bounded exception.** Some TUIs complete a synchronized-output block by
  showing the cursor at column 1, then send the real composer placement in a separate frame. The ordinary
  ceiling presented that transient state and the floor delayed its already-arrived correction. A visible
  session whose last completed DEC-2026 block has exactly that shape is held until a later placement joins
  the buffer or `TRANSIENT_CURSOR_FRAME_HOLD_MS` expires. This is terminal semantics, never a backend-id
  branch; hidden sessions keep their background cadence, and the timeout preserves a legitimate column-1
  placement.
- **Do not "fix" the echo latency by dropping the settle.** A lone chunk with nothing behind it waits
  `FLUSH_SETTLE_MS` instead of one frame. That is the price, and it is the whole mechanism.

`test/terminal-background-write.test.js` holds the three ordinary bounds plus the structural hold and its
timeout. The old test asserting an immediate rAF for a visible session was replaced, not weakened — that
guarantee is what #513 removed on purpose.
