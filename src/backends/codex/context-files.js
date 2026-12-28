'use strict';
// backends/codex/context-files.js — what Codex puts into a session's context from files, when, and up to which size (#964,
// spec 57). The shape of the answer is documented in `../context-files.js`.
//
// Source of every rule and number: developers.openai.com/codex/guides/agents-md and /codex/skills, read 2026-12-28 with Codex
// 0.179.0 installed. One file per folder from the repository root down to the project, joined until `project_doc_max_bytes`.

const path = require('path');

const toml = require('smol-toml');
const { createReader, splitFrontmatter, foldersBetween, deadHooks } = require('../context-files');

const DEFAULT_MAX_BYTES = 32 * 1024;
const NAMES = ['AGENTS.override.md', 'AGENTS.md'];

const kib = (n) => `${Math.round(n / 102.4) / 10} KiB`;

/** What the user's `config.toml` changes about the answer. An unreadable file means the defaults. */
async function settingsOf(reader, home) {
  let config = {};
  try { config = toml.parse((await reader.read(path.join(home, 'config.toml'))).text || ''); } catch { config = {}; }
  const max = config.project_doc_max_bytes;
  const names = Array.isArray(config.project_doc_fallback_filenames) ? config.project_doc_fallback_filenames : [];
  const switches = config.skills && Array.isArray(config.skills.config) ? config.skills.config : [];
  return {
    maxBytes: Number.isFinite(max) && max >= 0 ? max : DEFAULT_MAX_BYTES,
    fallbacks: names.filter((n) => typeof n === 'string' && n && !/[\\/]/.test(n)),
    listsDescriptions: !!(config.features && config.features.omit_skill_descriptions === false),
    switches: switches.filter((s) => s && typeof s === 'object'),
    runsHooks: !(config.features && (config.features.hooks === false || config.features.codex_hooks === false)),
  };
}

/** The command hooks of a `hooks.json` or of `[hooks]` in a `config.toml`; Windows can have a command of its own. */
function commandHooks(config) {
  const out = [];
  const events = config && config.hooks && typeof config.hooks === 'object' ? Object.values(config.hooks).filter(Array.isArray) : [];
  for (const group of events.flat()) {
    for (const h of group && Array.isArray(group.hooks) ? group.hooks : []) {
      if (!h || h.type !== 'command') continue;
      const command = (process.platform === 'win32' && (h.commandWindows || h.command_windows)) || h.command;
      if (typeof command === 'string') out.push(command);
    }
  }
  return out;
}

/** @param {object} deps `{ codexHome(), userHome(), listResources({ projectPath }), expandResource(entry), isTrusted(projectPath) }` */
function createContextFiles(deps) {
  return async function contextFiles({ projectPath = null } = {}) {
    const home = deps.codexHome();
    const userHome = deps.userHome();
    const reader = createReader([projectPath, home, userHome]);
    const settings = await settingsOf(reader, home);
    const files = [];
    const notes = ['What Codex tells the model about its custom agents at the start is not documented, so an agent counts nothing there.'];
    const seen = new Set();
    const keyOf = (p) => path.normalize(p).toLowerCase();

    /** The first non-empty file of `names` in `dir`: `{ file, text }` or null. */
    async function firstOf(dir, names) {
      for (const n of names) {
        const file = path.join(dir, n);
        const { text } = await reader.read(file);
        if (text && text.trim()) return { file, text };
      }
      return null;
    }

    const global = await firstOf(home, NAMES);
    if (global) {
      files.push({ path: global.file, name: '~/.codex/' + path.basename(global.file), scope: 'global', kind: 'instructions', load: 'always',
        text: global.text, always: global.text.length, onDemand: 0, flags: [] });
    }

    const repo = projectPath ? await reader.repoRootOf(projectPath) : null;
    const chain = projectPath ? foldersBetween(repo || projectPath, projectPath) : [];
    let used = 0;
    for (const dir of chain) {
      const hit = await firstOf(dir, [...NAMES, ...settings.fallbacks]);
      if (!hit) continue;
      const bytes = Buffer.byteLength(hit.text);
      const room = Math.max(0, settings.maxBytes - used);
      const loaded = bytes <= room ? hit.text : Buffer.from(hit.text).subarray(0, room).toString('utf8');
      used += bytes;
      files.push({
        path: hit.file, name: path.relative(projectPath, hit.file).split(path.sep).join('/'), scope: 'project', kind: 'instructions',
        load: 'always', text: hit.text, always: loaded.length, onDemand: 0,
        flags: bytes <= room ? [] : [{ level: 'limit', text: `The project's instruction files are ${kib(used)} up to here. Codex stops at ${kib(settings.maxBytes)}, so the rest is not loaded.` }],
      });
    }

    /** Is the skill on? The last entry that names it by path or by name decides. */
    const isOn = (file, name) => {
      let on = true;
      for (const s of settings.switches) if ((s.path && keyOf(String(s.path)) === keyOf(file)) || (s.name && s.name === name)) on = s.enabled !== false;
      return on;
    };
    const addSkill = async (file, name, scope) => {
      if (seen.has(keyOf(file))) return;
      seen.add(keyOf(file));
      const { text } = await reader.read(file);
      if (text == null) return;
      const { fields, body } = splitFrontmatter(text);
      const said = settings.listsDescriptions && typeof fields.description === 'string' ? fields.description.length : 0;
      const always = isOn(file, fields.name || name) ? name.length + file.length + said : 0;
      files.push({ path: file, name, scope, kind: 'skill', load: 'listing', text, always, onDemand: body.length, flags: [] });
    };
    for (const entry of deps.listResources({ projectPath: null }).resources) { // the user's own; the project's come from the chain below
      if (entry.kind !== 'skill') continue;
      const expanded = deps.expandResource({ path: entry.path, source: entry.source, scope: entry.scope });
      if (!expanded || !expanded.ok) continue;
      for (const child of expanded.entries) await addSkill(child.path, (entry.fromPlugin ? entry.name + ':' : '') + child.name, entry.scope || 'global');
    }
    for (const [dir, scope] of [[userHome, 'global'], ...chain.map((d) => [d, 'project'])]) {
      const found = await reader.walk(path.join(dir, '.agents', 'skills'), (n) => n === 'SKILL.md', { followLinks: true, keepTop: true });
      for (const file of found.files.sort()) await addSkill(file, path.basename(path.dirname(file)), scope);
    }

    for (const [dir, scope] of [[path.join(home, 'agents'), 'global'], ...(projectPath ? [[path.join(projectPath, '.codex', 'agents'), 'project']] : [])]) {
      const found = await reader.walk(dir, (n) => /\.toml$/i.test(n), { skipDir: () => true });
      for (const file of found.files.sort()) {
        const { text } = await reader.read(file);
        if (text == null) continue;
        files.push({ path: file, name: path.basename(file, path.extname(file)), scope, kind: 'agent', load: 'on-demand', text, always: 0, onDemand: text.length, flags: [] });
      }
    }
    // Hooks of the user and of each folder on the way down. They run from the session's folder, so a relative path counts for a project only.
    const broken = [];
    const vars = { REPO_ROOT: repo };
    const looked = new Set();
    let untrusted = false;
    for (const [dir, scope] of settings.runsHooks ? [[home, 'global'], ...chain.map((d) => [path.join(d, '.codex'), 'project'])] : []) {
      for (const [name, parse] of [['hooks.json', JSON.parse], ['config.toml', toml.parse]]) {
        const file = path.join(dir, name);
        if (looked.has(keyOf(file))) continue; // a project in the user's home
        looked.add(keyOf(file));
        const { text } = await reader.read(file);
        let commands = [];
        try { commands = text ? commandHooks(parse(text)) : []; } catch { continue; }
        if (!commands.length) continue;
        if (scope === 'project' && ![projectPath, repo].some((p) => p && deps.isTrusted(p))) { untrusted = true; continue; }
        const shown = scope === 'global' ? '~/.codex/' + name : path.relative(projectPath, file).split(path.sep).join('/');
        const dead = await deadHooks(reader, text, commands, { vars, folder: scope === 'project' ? projectPath : null });
        for (const row of dead.rows) broken.push({ path: file, name: shown, scope, kind: 'hook', ...row });
        if (dead.cut) notes.push(`${shown} holds more hooks than are looked at.`);
      }
    }
    if (untrusted) notes.push("Codex loads a project's hooks only once the project is trusted. No trust is recorded for this folder, so its hooks were not looked at.");
    return { files, broken, notes: [...notes, ...reader.skippedNotes()] };
  };
}

module.exports = { createContextFiles };
