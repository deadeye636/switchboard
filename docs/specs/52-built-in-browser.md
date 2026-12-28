# 52 — The built-in browser

Issue #952. Status: **built**. The feasibility figures come from `scripts/measure-browser-view.js` (Electron 45.6.1, Windows).

A session's agent opens, reads and operates a web page through Switchboard's own MCP server. The page is a Chromium page
inside the app, so no external browser or MCP server is needed. The user can look at it in a pane and use it there.

## Decisions

| ID | Decision | Why |
|---|---|---|
| E1 | The page runs in the background. A button in the session's toolbar opens it in a pane. | It does not interrupt. |
| E2 | Local addresses are free. Any other one asks: allow once, always allow, deny. Lists per project and global; the project wins. | Page content can carry instructions aimed at the agent. |
| E3 | One browser profile per project, apart from the app's own. A worktree uses its project's. | Sign-ins are kept, projects stay apart. |
| E4 | "Deny" and "Allow once" last until the session ends. | Blocking for good is done in the lists. |
| E5 | The question covers opening a page, not the requests that page makes. | Asking about every CDN would ask all the time. Accepted: an allowed page can send data elsewhere. |
| E6 | The steps and the questions appear in the session flow. | The reader sees what happened. |
| E7 | Session cookies end with the app, as in an ordinary browser. Cookies with a date stay. | Owner. A setting for it is open. |
| E8 | An entry is a host with its port when that is not the default one, without the scheme. `example.org` covers `http` and `https`, not `www.example.org`. | The usual redirect from http to https would ask twice. |
| E9 | "Local" is `localhost`, names under `.localhost`, `127.0.0.0/8` and `[::1]`. An address in the home or office network asks. | A router page is not a dev server. |
| E10 | Only `http`, `https` and `about:blank` open. `file:` and every other scheme is refused without a question. | A page must not become a way to read files. |
| E11 | An address the user types into the pane's address field opens without a question and counts as allowed once. | The user has just said so. |
| E12 | Downloads, pop-up windows, file fields, printing and device permissions (camera, location, notifications) do nothing in this version, for the user in the pane as well. | Each needs a question of its own. |

## The parts

| Module | What it does |
|---|---|
| `src/shared/browser-address.js` | Pure: an address to `{ kind, entry }` (`local`, `web`, `blank`, `refused`), and the match against the lists. Used by main and the settings page. |
| `src/app/consent.js` | The question with its three answers, for this feature and for #954: one box at a time, 45 s, answers per session in memory, "always" written to a list. Knows no browser. |
| `src/app/browser-access.js` | The two lists (`browserAccess: { allow, block }` in the project's and the global settings) and their IPC doors. |
| `src/app/browser-page.js` | One page driven over the DevTools protocol: snapshot, click, type, wait, console, network, script. Takes a `send` function, no Electron. |
| `src/app/browser-view.js` | The Electron half: the view, its profile, where it is shown, the navigation guard, the lifetime. |
| `src/servers/browser-tools.js` | The `browser` tool group: schemas, argument checks, `run`. |
| `src/renderer/views/browser-pane.js` | The pane: address field, back, reload, end; the placeholder and what lies over it. |
| `src/backends/flow-app-tools.js` | The wording of a browser step in the flow, for every reader. |

The launch toggle is `browserTools`, off by default, declared by each backend that takes the app's MCP server. A session that
a review or a task started gets no browser (spec 39, depth 1).

Since #970 (2026-12-28) a global switch per tool group (Settings → Switchboard tools, off by default) lies under the backend's own value; `browserTools` follows that order.

## The tools

`browserOpen`, `browserSnapshot`, `browserClick`, `browserType`, `browserPress`, `browserWait`, `browserScreenshot`,
`browserConsole`, `browserNetwork`, `browserEval`, `browserClose`.

- A snapshot is the accessibility tree as text. Each element that can be used has a ref (`e12`); click and type take a ref. A
  ref is good until the next snapshot or navigation, and a stale one is refused with a sentence that says to take a new one.
- `browserType` on a choice list picks the option with that text.
- Everything a page says is data. The descriptions tell the model so.
- Text, console and network answers are capped and say when they were cut.
- The answer to `browserType` never repeats the text, and leaves out the query of the address it led to. A later snapshot can show it.
- Every command has a deadline in main, so a page that does not answer ends the call with a sentence. `browserClose` does not wait in
  the line of calls. Where the page is comes from the browser, not from the page, which could lie.

## The navigation guard

One hook, `webRequest.onBeforeRequest` for main-frame requests. It sees every way a page gets a new address (a link, a redirect, a
script, a form, the agent), and it can hold the request while the user is asked. On a no, the navigation is stopped before the
request is cancelled. That leaves the old page on screen; cancelling alone leaves an empty one (both measured, case `ask`).

Only the newest navigation is stopped: a no to an older one must not end what was started since. A page that raises five refused
questions by itself is refused without another one, until the user types an address.

Two ways around the hook are closed. A service worker answers a navigation before the hook sees it (measured, case `worker`), so a
site allowed once could open again unasked; the page runs with `Network.setBypassServiceWorker`. And a page that is no web site
(`about:blank`, also with a hash) may load nothing from the web: whatever it loads, the agent put there.

The block list holds for every request, also for a frame or a script inside an allowed page.

Not taken: refusing in `will-frame-navigate` and loading the address after a yes. A form loses its data that way, and a navigation
started over the protocol is not seen.

`browserOpen` asks before it makes a page at all. With no window to ask in, a refusal follows at once. A blocked entry is refused
without a question.

## Where the page is

A page needs a window to be clicked and photographed (measured: in no window both fail), and it answers no protocol command before its
first load, so it starts on `about:blank`. While its pane is closed it lies in a hidden
`BaseWindow` the module owns (not a `BrowserWindow`, so no broadcast and no window count sees it); while it is open, in the window that shows the pane. It keeps its state across the move. The hidden window
goes with the last page and with the main window, or the app would not quit.

**Over the pane.** The view covers all HTML. The pane asks the document what lies over its placeholder (`elementFromPoint` on a
grid, plus the boxes of the app's overlays). When something does, it takes a picture of the page, shows that and hides the view.
The page runs on behind it.

**Bounds** are measured in CSS pixels and scaled with the sender's zoom factor in main.

The browser belongs to its session: it ends with the session's exit, with `browserClose` and with the pane's End button. Closing
the pane does not end it. When the session moves to another window, the pane moves with it.

## In the flow

Each reader asks `flow-app-tools.js` for the label of a call to the app's server. It names the action and the address or
element, and only fields on its own list reach the step, so typed text is in no label and not in the step's input. The result of a
later snapshot can hold it, because a field's value is part of the page. A Codex call arrives as
script source; when its arguments cannot be read, the step gets a general label and the source is dropped.

A question is recorded in the session's timeline (`browser-permission`) with its answer. Main adds those records to the flow as steps of the kind
`event`, so the tab and every export show them.

## Known gaps

- Measured on Windows only. Driven by one model so far: Claude Haiku filled in and sent a form, read the answer, was refused an
  address and closed the browser. Codex, Pi and agy have not used it; the rest of the click test called the tools over the session's
  MCP endpoint (`scripts/mcp-call.js`).
- A question can wait 45 seconds. A page that sends the agent on to a second address in one call can pass a CLI's limit for a call.
- While the app's window is hidden or covered, the pane reacts late: Chromium slows a page nobody sees.
- Elements inside a frame from another site are not in a snapshot.
- The app's keyboard shortcuts do not work while the page has the keyboard.
- The pane needs panes mode. In grid mode the button says so.
- Some providers refuse sign-in in an embedded browser (R2).
- A page that is open can show any other address that is not blocked inside itself, and the agent can put such a frame there with
  `browserEval`, also in a local page. That follows from E5; only the block list stops it.
- An agent with a shell can reach any address without this browser. The lists steer this browser, not the machine.
