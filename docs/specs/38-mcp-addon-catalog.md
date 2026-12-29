# 38 — MCP addon catalog: find an external MCP server, see whether it is installed, copy the command

Issue #790. Status: **built** (see "As built"; the plan was `docs/plans/790-mcp-addons/`, local). This is the
install-side companion to [spec 36](36-external-mcp-servers.md): there a project names the servers it wants and
Switchboard puts them in front of a launched CLI; here the user finds one, learns whether it is on this machine, and
gets the exact command to install or remove it. As first built, Switchboard ran none of it; since #977 it installs,
updates and removes a PyPI or npm server in a terminal tab, after a question. Spec 34 recorded the scope decision (D5,
"Later phases" item 6); this file is the design behind it.

**Changed since (#977).** The text below describes the catalog and the search as first built. Since then:

- **The catalog is empty.** Its three entries were an example. The settings leave that list out while there is none: no
  rows, no PATH check, no project picker. What reads an entry (the token rule, the detection, the hand-off to a project)
  stays, for a reviewed list to come back to.
- **The Marketplace lists the servers of GitHub's MCP registry**, the most starred first, 30 at a time with *Show more*,
  and the search asks the same registry. A row says how a server is had (`uv`, `pipx`, another package kind, `remote`)
  and its stars; its page adds the licence and the address of a remote server. This changes D4: the first page is asked
  for when the Marketplace is first shown, without a click. That request carries nothing of the user's. A term is still
  sent only on Search or Enter.
- **The official registry is the fallback of a search**, and the page says so when it answered. A list without a term
  has no fallback, because that registry has no order by use and starts at "a"; it says it failed and offers *Try again*.
- **Install runs from here**, which replaces D1 for the servers of the list. A server's page has an *Install* button beside
  each command main built, for a manager that is on PATH and answered. It asks first (server, package, source, licence,
  command, and that nobody here has reviewed the code), then types the command into a terminal tab of the main window.
  - Main builds the command again from the runtime and the package name; the page hands over no command text (D9, D10).
  - The tab is listed under the project the window is about, else the one in use, but the command runs in the **home
    folder**: cmd.exe looks a bare name up in the working directory first, so a repository's own `uv.exe` would run.
    A home folder that cannot be reached is refused, because a launch would fall back to the project.
  - A WSL terminal shell is refused with a reason, because the server would be installed for Linux. The shell goes by
    project: a project window is told at once, the global one in the tab, where the project is known (`hostShellOnly`).
  - The settings window is a child of the main one and would cover the tab, so it steps aside. The next open of the same
    settings shows it as it was, unsaved edits included; other settings load afresh, as they always did. Its Save keeps
    a value the main window changed meanwhile, unless that field was edited.
  - The question starts on Cancel, and names the source as its publisher's statement: a package can name any repository.
  - A package whose entry names an index other than `pypi.org` gets no command. uv and pipx would take that name from PyPI.
- **Installed is asked of the managers** (`uv tool list`, `pipx list --json`, `npm root -g`), not of PATH (D5 still holds for a catalog
  entry). It is read when the page is first shown and, after a command was handed over, when the window comes back or on
  *Check again*. The end of the command is not taken as proof: an install counts once a manager holds the package, a removal
  once it does not, an update once the version is another. An update that finds nothing newer shows no change, so the page
  stops waiting after ten minutes. A manager that could not be asked says nothing about a server, and the page says so in
  place of the button.
- **The *Installed* list** stands above the registry's and does not depend on it. The managers also hold programs that are
  no MCP servers, and cannot tell. The list shows what was installed from here (the settings row `mcp-packages`) and what a
  project names as a server: by its program, or by its package through `uvx`, `uv tool run`, `pipx run`, `npx` or `npm exec`, also behind `cmd /c` and `env`. It is not there
  while it would be empty. Anything else a registry server's own page recognises has the same two buttons there.
- **Update and Remove** run like Install. Before the question the managers and the projects are read once more, and the
  question names the projects that use the server and how many CLI sessions run in each. On Windows it says to stop them
  first, because files in use are neither replaced nor deleted. Remove leaves the projects' entries as they are.
  - A session counts by its project, not by what it really started, so the count is "may still use it".
  - Not looked at: a CLI's own configuration, and a server running outside Switchboard.
  - pipx updates and removes by the name of its environment. One installed with a suffix pipx writes with characters
    outside the package-name rule gets no buttons.
- **`npm` packages** are installed with `npm install -g`, updated with `npm install -g <name>@latest`
  (`npm update -g` stays within a version range) and removed with `npm uninstall -g`.
  - The name has to pass npm's rule for new names. One that ends like an archive is refused, because npm would take it for a
    file, and so is a package whose entry names a registry other than `registry.npmjs.org`.
  - D9 refuses a leading `@`, because PowerShell reads it as splatting. A scoped name is therefore typed in double quotes,
    tried in PowerShell 7, cmd.exe and Git Bash.
  - npm runs a package's install scripts at once, and the question says so.
  - A project uses one through `npx` or `npm exec`, by its program, or by a file in its global folder.
  - npm is asked only where its global folder is (`npm root -g`), and the packages there are read from disk: `npm ls -g`
    took 13 to 30 seconds on a busy machine. The read before a question asks only the manager concerned, and npm not at all
    while the folder it named last is there.
  - A link (`npm link`), an alias and a package that cannot be read get no Update: the registry's package of that name is another one. A package installed
    from git looks like any other, and there an update does take the registry's.
  - The command is `npm`, so in PowerShell it is `npm.ps1`, which a machine that forbids scripts refuses in the tab.

What the two registries answer is under "Registry facts".

Reflex 16 applies: a new settings category, an outbound request and a hand-off between two settings scopes are new
user flows. The decisions below are the owner's unless a row says otherwise; the points under "Open" are all answered.

## What changes for the user

Global settings gain a category **MCP servers** ("Installed on this machine") in the Extensions group. (Since #803 the
category is **Marketplace** in the Plugins group of both settings windows, with the same id `mcp-addons`; its entries
are one-line rows that open a detail page. See [spec 40](40-plugins-manager.md).) It lists a
short, fixed catalog of servers kept in the repository. Each row says what the server is, where it comes from
(upstream URL), its licence, which runtime installs it, and whether that runtime and the server are found on this
machine. A row shows the exact install and the exact uninstall command with a **Copy** button. The user pastes it into
their own terminal. Switchboard never starts a package manager.

A row also has **Add to project**: pick a project, and that project's settings open on its *MCP servers* cards (since #803 the
MCPs view) with the Add form already filled in for this server. Nothing is stored until the user presses Save there. Installing is per
machine, enabling stays per project (spec 36, D-A2).

Below the catalog a **Search the MCP registry** box. It sends nothing until the user presses Search (or Enter in the
box). Results are marked **Unverified**, are plain text, and offer Copy at most: they cannot be added to a project from
here and are never run.

## Decided

| | Decision | Why |
|---|---|---|
| D1 | *(Replaced for the servers of the list, see "Changed since".)* **Flow (b): show the command, never run it.** Install and uninstall are text with a Copy button. Switchboard starts no package manager. Flow (c), running it after a confirmation, is a separate later decision. | Owner (spec 34, D5). A package manager changes the machine outside the app's data directory. |
| D2 | **A static catalog in the repository, maintained by pull request.** Each entry: name, upstream source URL, licence, runtime (`uv` or `pipx`), install and uninstall command, and the stdio line a project card needs (command and arguments). Started with the three servers the issue names, removed with #977. | Owner (E31 a). A reviewed list is the only part Switchboard can stand behind. |
| D3 | **"Verified on <date>" lives in this spec, never in the UI.** The catalog verification table below records, per entry, the date the source, licence and commands were checked against upstream. | Owner (E31 a). A date on screen reads as a guarantee the app cannot keep. |
| D4 | *(Changed for the first page, see "Changed since".)* **A public-registry search, only on an explicit click, results marked "Unverified".** Results are text with Copy; never run, never added to a project from here. Every registry string is escaped (set as text, never as markup); the command shape is validated in main before it reaches the renderer. | Owner (E31 b). The registry is third-party data; the catalog is the reviewed path. |
| D5 | **"Installed" is the PATH resolver's answer and nothing else.** Detection is `resolveCommand(s)` in `src/app/path-resolve.js`, no process started. "Not found" means "not found on PATH", with the evidence rules of spec 36 slice D (missing only with evidence, otherwise "not checked" and the reason). | Owner (E32 a). The resolver exists, starts nothing, and slice D already decided what counts as evidence of absence. |
| D6 | **The list lives in the global app settings; installing is per machine.** "Add to project" hands off to that project's existing external-MCP cards; enabling stays per project. | Owner (E33 b). One place for the machine, one place for the project (D-A2). |
| D7 | **Switchboard distributes nothing.** The catalog names upstream sources; an install pulls from the source the user pasted into their own terminal. Each row shows the licence as upstream states it, including a non-open one. | Owner (spec 36, D-A5; the issue). |
| D8 | *(Changed, see "Changed since": the servers installed from here are remembered.)* **No stored state in v1.** No new setting, no new `SWITCHBOARD_*` variable, so `docs/settings-reference.md` is unchanged. Detection runs when the category is first shown and on **Check again**. | Planner, from E31 to E33: nothing in them needs to persist. Revisit if a stored choice is added. |
| D9 | **A catalog command is data, and one string for every shell.** The catalog stores a command as an argument list. A token may hold letters, digits and `. _ - @ : + = /` only, and may not start with `@` (PowerShell reads `@name` as an argument as splatting), so the joined string means the same in PowerShell, cmd and POSIX shells. A test rejects any entry that breaks the rule. | Planner; the leading `@` from the T2 verifier (O10, owner 2026-10-27). Command text that quotes differently per shell is the worst failure mode of this feature: a user pastes it. |
| D10 | **A registry result carries a command only when main can build it from a validated field.** Main never forwards a command string taken from the registry as it came. A package whose registry or identifier main cannot build safely shows its identifier and source as text and no command. | Planner, from D4. The same rule as D9, for text nobody reviewed. |
| D11 | **Hand-off carries a catalog id, never text.** The seed that opens the project's Add form is the id of a catalog entry; the project window looks the entry up itself. A registry result has no hand-off (D4). | Planner. An id cannot smuggle a command into a form through a URL. |

## The catalog entry

One entry per server: `id` (the card name, matching the card name rule of spec 36), `name`, `summary`, `source`
(an `https` URL), `licence` (as upstream states it, text), `runtimes` (each: `runtime`, `install` and `uninstall` as
argument lists), and `stdio` (`command`, `args`: what the project card gets). `stdio.command` is the executable the
install puts on PATH, which is also the name detection looks for. The entry reaches the project's form through the
existing form model (`entryToForm`/`formToEntry` in `src/shared/external-mcp-form.js`) and is checked by the one
validator (`validateExternalMcpServers`, spec 36 D-B7). The catalog adds no rule of its own to what a card may hold.

The runtime itself (`uv`, `pipx`) is looked up the same way, so a row can say "uv not found" before it offers an
install command that needs it.

## Detection

A row asks two questions of PATH: is the runtime there, and is the server's executable there. Both go through
`checkExternalMcp` (`src/app/external-mcp-check.js`): the catalog's commands become throwaway stdio entries and the
reply's `command` facts are read; the variable and backend facts are not used. The reply carries a state
(`found`, `missing`, `unknown`) and a reason code, which the renderer maps with the existing `reasonSentence`
(exported from `src/renderer/panels/settings-external-mcp.js`). The check runs when the category is first shown, not
when the window opens, and again on **Check again**. Open point O5 records why the existing IPC is used.
`probeEntries` and `readProbe` in `src/shared/mcp-addon-catalog.js` build the throwaway entries (one per distinct
executable) and read the reply back per command. A probe the reply says nothing usable about (rejected, absent, another
name, a state outside `found`/`missing`/`unknown`) reads as `unknown` with reason `no-answer`, which `reasonSentence`
words neutrally, never as `missing`.

Two honest limits, both shown in the UI text:

- **It is the PATH Switchboard was started with.** A tool installed after the app started may not be visible until the
  app restarts. The sessions Switchboard launches use the same PATH, so the answer matches what a launched CLI would
  find.
- **Found is not working.** The executable exists; nothing was started, no version was read.

## The registry search

*(As first built. The source, the first page and the live region changed, see "Changed since" and "Registry facts".)*

The request is made in main only (the renderer's CSP allows no outbound request) by a new `src/app/` module with one
IPC, bound in `src/preload.js`. It is a plain `GET` to one fixed host over `https`, with a timeout, a response-size
cap and no redirect to another host. The search term is the only thing that leaves the machine: it is sent to the
registry's operator, which is why the request is click-only and the box says so beside the button (O8). A stale reply
is dropped by a sequence number; an error is a fixed sentence through `src/app/readable-error.js`; results are an
`aria-live` region.

The reply main returns holds names, short descriptions, the source URL as text, and per package the registry name, the
identifier and, where D10 allows, the install commands for `uv` and `pipx` (the catalog's two runtimes; no uninstall
command, since nothing is detected for a registry result). Strings are length-capped and stripped of control characters in main, and
set as text in the renderer. The registry is the official MCP Registry (O1); what its entries carry is under
"Registry facts" below.

## Hand-off to a project

The **Add to project** control is a project picker plus a button. It opens the project's settings
(`window.api.openSettingsWindow('project', path, { addon: id })`) with a seed naming the catalog id. The settings window is one
window: the call navigates it from the global scope to the project scope, as Project settings in the project row's menu does today. The seed has
to survive that reload, and `settingsQuery` (`src/app/windows.js`) compares queries by their JSON, so it travels as a
query key (O2). The project window selects the *MCP servers* category and opens the Add form seeded from the catalog
entry. Save is the project window's own and persists the list as usual; Cancel stores nothing.

A project window already open with unsaved edits is reloaded by a seeded open and loses them, and so does the global
window the user is leaving (O3).

## Open

**Answered (owner, 2026-10-27): every point below as recommended, and D8 to D11 above are confirmed.** The
table keeps the reasoning. O1's open facts were read in plan step T1 and are under "Registry facts"; O10 was added
during the build (see "As built").

| | Open point | Recommendation |
|---|---|---|
| O1 | **Which registry.** The official MCP Registry (`registry.modelcontextprotocol.io`) is the MCP project's own and vendor-neutral. It has been in preview since 2025-09-08, and secondary sources say its REST API was frozen at `v0.1` on 2025-10-24; both are unverified here. Whether a package entry carries a runtime hint a command can be built from is also unverified. The aggregators (Glama, Smithery, mcp.so) are commercial. The cost of any registry: a new outbound request, and the search term leaves the machine. | The official registry; no aggregator. The first plan step reads the published schema and records it here before anything relies on it. If it carries no usable runtime data, results show identifier and source only (D10). |
| O2 | **Seed carrier** across the settings window's reload: a `settingsQuery` key, or a one-shot stash in main. | A query key (`addon=<catalog id>`): it rides the load like `scope` and `path`, and the "same thing" comparison then treats a seeded open as different. |
| O3 | **Picker against a window with unsaved edits.** A seeded open reloads the one settings window, so the unsaved edits of the open project window (if it is that project) and of the global window the user is leaving are lost. | Warn with the existing control dialog before the hand-off; refuse nothing. Revisit when a dirty flag exists for the settings window. |
| O4 | **A new renderer file or an extension of `src/renderer/panels/settings-external-mcp.js`.** A new file is a three-file change (script tag, `test/fixtures/script-order.json`, `ALLOWED_BINDINGS` in `test/backend-integrations.test.js`). | Extend the existing file: the hand-off needs its form, `reasonSentence` and `cardButton`. Split it only if it grows past one reader's grasp. |
| O5 | **`checkExternalMcp` without a project, or a global IPC.** Read in `src/app/external-mcp-check.js`: `projectPath` is optional (`null` is handled), bare names are looked up on PATH, and the validator accepts a stdio entry with a name and a command. So it works without a project. The cost is a throwaway entry per name and the backend and variable facts computed and ignored. | Reuse it; add a test that runs `checkEntries` with no project over the catalog's names. A global IPC adds a handler and a module for no new fact. |
| O6 | **Where the catalog lives and its format.** | A module under `src/shared/` in the UMD shape of `src/shared/external-mcp-form.js`: the renderer reads it, and main validates a seed id against it. Data plus a small `commandLine` helper that enforces D9. It names servers, not backends, so reflex 5 is not touched. |
| O7 | **`uvx` without an install.** `uvx <package>` runs a server from a cache: there is no executable on PATH to detect and nothing to uninstall. | Catalog the installed form (`uv tool install`, `pipx install`); say in the row text that `uvx` is the runtime that makes the zero-install form possible and that it is not what is detected. Do not add a zero-install row in v1. |
| O8 | **Disclosure for the registry request.** Whether a hint next to the button is enough, or a setting should turn the search off. | A hint, always visible: "Press Search to send this text to the registry." No setting (D8). |
| O9 | **Wording of the PATH limit.** The restart caveat above is true and easy to miss. | One sentence under **Check again**: "Checked against the PATH this app started with." |

## Catalog verification

One row per entry with the date the source, licence, executable name and both commands were checked against the
upstream project, and what was checked them against. The catalog has no entry since #977, so there is no row.

The uninstall lines come from the runtimes themselves: `uv tool uninstall <NAME>` (`uv tool uninstall --help`, the
argument is the tool name) and `pipx uninstall ENVIRONMENT` (the pipx CLI reference,
`pipx.pypa.io/stable/reference/cli.html`; the environment is named after the package). The rules an entry has to keep
are checked by `test/mcp-addon-catalog.test.js`, over the example in `test/fixtures/mcp-addon-catalog.js`.

## Registry facts

GitHub's registry, read on 2026-12-29, unauthenticated:

- **Endpoint.** `GET https://api.mcp.github.com/v0.1/servers`, the same shape as the official one below, with `search`,
  `version=latest`, `limit` and `cursor`. The reply's `metadata` carries `nextCursor` and `total` (1453).
- **Order.** By stars, highest first, also in a search.
- **GitHub's own fields** are in `server._meta["io.modelcontextprotocol.registry/publisher-provided"].github`: `license`,
  `stargazerCount` and more, also the whole readme. One page of 30 is 1.3 MB for that reason, hence the size limit of
  its own. In the official registry the publisher writes that part, so the app does not read it there.
- **Limits.** `x-ratelimit-limit: 10` and `cache-control: max-age=300`. The app keeps an answer for those five minutes, in
  memory only, and has a sentence of its own for a 429.
- **Terms.** No page was found that names this address for other clients, or its terms. The addresses are in one place
  (`SOURCES` in `src/app/mcp-registry.js`) so that they can be changed.

The official one says of itself that it "is not intended to be directly consumed by host applications"
(`modelcontextprotocol.io/registry/about.md`, read on 2026-12-29), which is why it is only the fallback.

Read on 2026-10-27 (plan step T1) against the live service, unauthenticated.

- **Endpoint.** `GET https://registry.modelcontextprotocol.io/v0.1/servers` answers JSON with no login. `v0` answered
  the same body. Parameters used: `search` (a substring of the name), `version=latest` and `limit`; the reply is
  `{ servers: [...], metadata: { count, nextCursor? } }`, and a further page is asked with the cursor.
- **One server, many rows.** Without `version=latest` a search answers every published version of a server as its own
  row (a search for jcodemunch returned three versions of one server, each `isLatest: false`). The search therefore
  always sends `version=latest`. A row is `{ server, _meta }`, and `_meta["io.modelcontextprotocol.registry/official"]`
  carries `status`, `isLatest` and dates.
- **Schema.** Each `server` names its schema: `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`.
  A server has `name` (reverse-DNS, e.g. `io.github.<owner>/<repo>`), `title`, `description`, `version`, `repository`
  (`url`, `source`), and `packages` and/or `remotes`.
- **A package** requires `registryType` (`npm`, `pypi`, `oci`, `nuget`, `mcpb`), `identifier` (a package name, or a URL
  for a direct download) and `transport`; optional are `version`, `runtimeHint` (examples in the schema: `npx`, `uvx`,
  `docker`, `dnx`), `runtimeArguments`, `packageArguments`, `environmentVariables`, `registryBaseUrl`, `fileSha256`.
- **The runtime hint is optional and was absent** on the three catalog servers: each is
  `{ registryType: "pypi", identifier: "<name>-mcp", transport: { type: "stdio" } }`. So a command cannot come from the
  hint. Under D10 main builds one only from `registryType: "pypi"` plus an identifier that passes the PyPI name rule
  (`uv tool install <identifier>` / `pipx install <identifier>`); every other package type, and a server with only
  `remotes`, shows its identifier and source as text and no command.
- **Not found:** published usage terms or a rate limit for unauthenticated clients. The service calls itself a
  preview, so the plan treats its shape as able to change: the reply is validated field by field and anything
  unexpected is dropped, never passed through.

## As built

Built on 2026-10-27, as planned, with the open points O1 to O10 answered as recommended.

| Part | Where |
|---|---|
| The catalog, the D9 token rule, the probe entries and reading their answer | `src/shared/mcp-addon-catalog.js` (`MCP_ADDON_CATALOG`, `commandLine`, `findCatalogItem`, `entryFromCatalog`, `probeEntries`, `readProbe`, `catalogProblems`); `test/mcp-addon-catalog.test.js` |
| Install, update, remove, and what is installed (#977) | `src/app/mcp-packages.js`, IPCs `mcp-packages-installed` and `mcp-package-run`; `runInMainWindow` in `src/app/windows.js`; `runCommandTab` in `src/renderer/dialogs/dialogs.js`; `test/mcp-packages.test.js`, `test/windows-settings-seed.test.js` |
| The registry search | `src/app/mcp-registry.js`, IPC `mcp-registry-search`, `window.api.searchMcpRegistry(term, cursor)`; `test/mcp-registry.test.js` |
| The global category and Add to project | `bindAddons` and `openSeeded` in `src/renderer/panels/settings-external-mcp.js`; the host in `src/renderer/panels/settings-global-html.js` (`data-cat="mcp-addons"`); `test/settings-mcp-addons.test.js`. Since #803 the Marketplace of the Plugins group in both windows; in a project window Add to project opens that window's own Add form (spec 40, E9). |
| The seed | `settingsQuery`/`shownQueryKey` in `src/app/windows.js`, `window.__SETTINGS_SEED__` in `src/renderer/panels/settings-window.js`, taken once in `src/renderer/panels/settings-panel.js`; `test/settings-window-scope.test.js`, `test/settings-mcp-addon-handoff.test.js` |

What differs from the plan, and why:

- **O10, added during the build.** D9 also refuses a token that starts with `@`, since PowerShell reads `@name` as an
  argument as splatting. The registry identifiers go through the same rule.
- **Two install commands per registry package.** A `pypi` package with a valid name gets the `uv` and the `pipx`
  install line, the catalog's two runtimes, rather than one command. There is no uninstall line, because nothing is
  detected for a registry result.
- **Registry text** is cleaned by Unicode class. Control and format characters (zero-width, bidi, the tag characters)
  are removed, tabs, line breaks and line separators become a space, and a cut never splits a surrogate pair. A reply
  that is not JSON gets a fixed message, so an error page that echoes the term cannot put it in the debug log.
- **O7.** The sentence about `uvx` is in the category's hint, once, not in every row.
- **The picker** offers projects on the project list that exist on disk. Hidden ones, ones known only to a backend's
  config, removed ones and worktrees are left out; a worktree's settings are its project's anyway. The list is read
  once per panel build, when the category is first shown.
- **The seed and the open window.** The window's "already showing this" key leaves the seed out. A seeded open always
  loads, and a plain open of the same project afterwards only raises the window, so it keeps the form the seed
  opened. A renderer reload re-reads the URL and opens the form again; nothing is written until Add and Save.
- **No `addonsHtml`.** The category's host is static markup and `bindAddons` builds every row with the DOM, so no
  catalog or registry text passes through `innerHTML`.

What the click test (G2, on the demo instance) showed:

- The PATH check and the project list run on the category's first show, not when the window opens.
- Rows read "found" or "not checked: <reason>". The demo's PATH has a relative folder, so `pipx`, which is not
  installed there, read as not checked rather than missing. (Before #793; that entry is an unexpanded `%USERPROFILE%`
  folder, and the row now names it as such.)
- One live registry search for "jcodemunch" returned one Unverified card with both install lines.
- The settings search kept the matching rows.
- Add to project showed the warning. Cancel opened nothing. Confirm opened the project on MCP servers with the form
  filled in, and a plain open of the same project kept that form.
- Add drew the card. The window's Cancel stored nothing, Save stored the entry, and reopening showed the card with
  the facts line saying which backends take it.

Not done in the click test:

- A session launch carrying the server through `--mcp-config`. The entry the form writes is an ordinary spec 36
  entry, and that injection path is confirmed there.
- Clicked later (2026-10-29, demo instance): Copy wrote the row's text to the system clipboard, read back with the
  operating system's own reader (a source URL and a `uv tool install` line); and two searches started back to back
  both answered, with the eleven results drawn once.
- Still not done in the app: a search with the network down (it needs the machine's network cut), typing without a
  request, and a long or odd name. The unit tests with a fake `fetch` and a fake IPC cover them.
- An unsaved edit in the global window followed by a seeded open. The warning dialog says the edits are lost, and a
  seeded open reloads the window, so they are.

## Known limits

- The catalog is empty since #977; it is not a store (the issue: not a general plugin or
  extension store).
- A found executable is not a working server, and an installed server on a PATH the app has not seen reads as missing.
- Registry results are unreviewed. The label says so; nothing here makes one safer than it is.
- No uninstall check: after the user runs the uninstall command, **Check again** is how the row learns of it.
- The registry request uses Node's `fetch` in the main process, not Electron's `net` module, so a system proxy setting
  is presumably not applied. Not measured.
- Flow (c), running the command after a confirmation, is not designed here.
