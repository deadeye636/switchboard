---
paths:
  - "src/backends/resource-expand.js"
  - "src/backends/*/index.js"
  - "src/backends/*/resources.js"
  - "src/backends/*/plugins.js"
  - "src/backends/*/trust.js"
  - "src/backends/claude/config.js"
  - "src/app/backend-resources.js"
  - "src/app/resource-*.js"
  - "src/app/plugins-inventory.js"
  - "src/app/skills.js"
  - "src/backends/index.js"
  - "src/backends/claude/global-instructions.js"
  - "src/app/format-validate.js"
---

# A backend's resources: listing, reading, writing

The rules for the whole area are in `.claude/rules/backends.md`.

## A directory is listed; `expandResource` reads it (#440)

`listResources` names a customization directory as ONE row. What is inside it comes from
`expandResource({ path, source, scope })`, and the walk itself is shared —
`src/backends/resource-expand.js` holds three modes (`skillTree`, `flatFiles`, `dirs`) and each backend
declares which rule each of its directories follows, keyed by the `source` its listing entry carries.

**The rules may be a FUNCTION, not only a map** (#463). Plugin skills are one directory per installed
plugin, so the source carries the plugin's name and no static key can spell it; the backend resolves the
rule instead. That keeps a plugin layout inside the backend's own folder — the walk is still the shared
one. **Two backends do this now** — Claude (#463) and Codex (#536) — and the second one is the reminder
that the resolver has to keep answering the STATIC sources too: a resolver that forgot its map would leave
every ordinary directory unexpandable, and `reachable()` gates read, write and delete on that same answer
(`expandResource.knowsSource`), so nothing else would notice.

A listing entry may also carry `originLabel`, for a directory whose path does not say what a reader should
call it (a plugin is cached under the MARKETPLACE's name, not its own), and `fromPlugin: true`, for a directory a
plugin installed and keeps — the Skills page offers no Delete there, because the plugin's next update would bring
it back (#803 O5). Claude and Codex mark their plugin skill directories; a backend that marks nothing has none. **And a name that becomes a path
segment is checked before it is joined**: Codex builds its cache path out of an install key from
`config.toml`, and a key spelled `../../..@marketplace` put an arbitrary directory into the listing — which
IS the allow-list every other guard consults. A segment out of a config file is user input.

**Do not put the walk back into `listResources`.** hermes and pi used to enumerate inline, so every
settings-panel open paid for a recursive scan — hermes capped at 500, pi uncapped and unguarded, where
one unreadable subdirectory threw and took the whole listing with it.

**Containment is checked against `realpath`, not against how a path was spelled.** A skills directory is
where symlinks live; `path.relative` alone passes a link that points at a private key.
`app/backend-resources.js` re-derives the listing per call and refuses anything not under a listed
directory — that re-derivation is also what makes a changed store override fail closed.

The real-path half is `app/path-containment.js` since #474, so the resource listing and the plan/handoff directories
give one answer rather than two that drift. What stays here is the CHEAP half and the one difference: the
lexical pre-check that catches `..` before the filesystem is touched, and the rule that a resource has to
EXIST to be handed over. The shared check answers about the nearest existing ancestor instead, because its
other callers name files that are not there yet — do not "simplify" that difference away.

**A path this app HANDS BACK is spelled in the namespace it was ASKED about (#544).** The listing is the
allow-list, and it is spelled the way the project was opened; a path derived from `realpathSync` is spelled
the way the disk holds it. On a project reached through a junction or a symlink those are two strings for
one file, and `createResource` used to validate against the real one and answer with it — so the renderer
opened what it had just created and was told the path is not a discovered resource. Validate against the
real path, write through it, and answer under the directory that was named. `expandResource` already works
this way: it joins onto the listed directory, which is why nothing else in the chain had this bug.

**And a compare that reaches a SCOPE is a containment question too (#545).** `claude/plugins.js` decides
whether a locally installed plugin belongs to the project in front of the user; that answer becomes the
listing entry's `scope`, and it went through a resolved-string compare that was blind to links and
lowercased unconditionally. It asks `app/path-containment.js` (`samePath`) now — the same import direction
`codex/plugins.js` already takes, and the same one CLAUDE.md rule 11 makes mandatory for `safe-write.js`.

## Writing one back is a SECOND declaration (#441)

Reading a resource asks whether the path is reachable. WRITING one asks two more questions, and both
are the backend's:

- **`resourceEditing: { extensions: [...] }`** — which of its files the app may save at all. This is
  what makes "nothing executable" mechanical rather than a promise: pi keeps skills as markdown but
  extensions as `.ts`, hermes hooks are arbitrary files, and a list in the core naming which is which
  would be backend knowledge in the one place the design rule forbids it (`.claude/rules/backends.md`). **A backend that declares nothing is
  read-only** — the honest default, rather than a guess about what is safe to overwrite.
- **`resourceScaffolds: [{ kind, layout, sources, template }]`** — what it can CREATE and where. `sources`
  is the same key `expandResource` reads, which is what ties a scaffold to a directory the listing
  already names: a new directory in the listing cannot silently become a create target, and a kind
  cannot be created in a directory that holds a different one. An empty array is an answer.
  A scaffold may add **`dirFor({ scope, projectPath })` → `{ path, source } | null`** (#708): the folder the
  FIRST file of its kind goes into when the listing names none, built with the same joins the listing makes,
  from the store-override-resolved home. The core (`missingDirFor` in `src/app/backend-resources.js`) still
  checks the source, the expander, absence and project containment; spec 24 has the rest.

Three rules around them that are not the backend's:

- **Every guard is re-derived per call** — the listing, the containment check, the format check. Nothing
  is cached in the renderer, so a store override that changed since the list was drawn fails closed.
- **The bytes go through `src/app/safe-write.js`**, never `fs.writeFileSync`: the baseline compare that
  refuses to overwrite a change the editor has not seen, the atomic rename, and the file's own line
  endings and BOM. `src/app/format-validate.js` decides whether the text still parses — by extension,
  because TOML is TOML for every backend.

  **This is not only about the resource editor.** A backend that writes a CLI's config for a feature of
  its own is under the same rule, and both places that did it kept their own temp-file-and-rename for
  months (#542): `claude/config.js` (`~/.claude.json`), `codex/trust.js` (`config.toml`) and
  `pi/trust.js` (`trust.json`) are the writers, and each one is a read-modify-write of the WHOLE file —
  which is what makes the baseline the property that matters. A refusal there is not a failure: re-derive
  against the text that IS on disk and write again, bounded (three attempts is what all three take).
- **Deleting is narrower than writing.** The path must be one the EXPANSION named, of a kind with a
  lifecycle. A settings file is a listed FILE and never an expansion entry, so it is unreachable by
  construction rather than by a deny-list. Which kinds those are is the core's vocabulary, and the
  payload stamps each row with the answer so the renderer never names one.
