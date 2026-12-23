'use strict';
// The SSH hosts an agent may use, and what it may do with them (#954, spec 53). A module of its own, because a remote project
// (#40) needs the same list.
//
// Stored: `sshHosts` (the list) and `sshAccess: { allow }` in the global settings, `sshAccess: { allow, folders }` in a project's own blob
// (the owner's, so a worktree shares it). `allow` holds host ids: the user said "always". `folders` are places outside the project an
// agent may copy files from and to. `sshPath` and `sshAgent` (global) name the program and the agent of this machine. This module is the keys' one writer; `settings.js` puts the stored values back on every write
// the renderer asks for, and an import drops them.
//
// A host is either `own` (address, user and key are here) or `config` (a name in the user's ~/.ssh/config, which `ssh` reads itself).
// Every text that ends up in an ssh config or on a command line passes a rule here, on save AND on read, so a value edited by hand
// cannot become an option.
//
// ctx: getGlobalSettings(), mergeGlobalSettings(partial), getProjectBlob(owner), persistProjectBlob(owner, value), notifyChanged(), log.
// Electron-free, db-free, names no backend.

const crypto = require('crypto');
const path = require('path');
const { settingsOwnerPath } = require('../shared/worktree-path');
const { pathKey } = require('./path-containment');

const MAX_HOSTS = 200;
const RULES = {
  name: /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u,
  address: /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,252}|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[A-Za-z0-9]+)?)$/,
  user: /^[A-Za-z0-9_][A-Za-z0-9._@\\-]{0,99}$/,
  alias: /^[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/,
  publicKey: /^(?:ssh|ecdsa|sk-ssh|sk-ecdsa)-[A-Za-z0-9@.-]+ [A-Za-z0-9+/]+={0,3}$/,
  id: /^h-[0-9a-f]{12}$/,
};
const plain = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const text = (v) => (typeof v === 'string' ? v.trim() : '');

/** One host as it may be stored, or the sentence that says what is wrong with it. -> { host } | { error } */
function checkHost(raw) {
  const r = plain(raw);
  const host = { id: RULES.id.test(r.id) ? r.id : '', name: text(r.name), kind: r.kind === 'config' ? 'config' : 'own' };
  if (!RULES.name.test(host.name)) return { error: 'The name needs a letter or a digit first, then letters, digits, spaces, dots, dashes or underscores.' };
  if (host.kind === 'config') {
    host.alias = text(r.alias);
    if (!RULES.alias.test(host.alias)) return { error: 'Choose a host from your SSH config.' };
  } else {
    host.address = text(r.address);
    host.user = text(r.user);
    host.port = r.port === undefined || r.port === null || r.port === '' ? 22 : Number(r.port);
    if (!RULES.address.test(host.address)) return { error: 'The address must be a host name or an IP address.' };
    if (!RULES.user.test(host.user)) return { error: 'The user name is missing or has characters that are not allowed.' };
    if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) return { error: 'The port must be a number from 1 to 65535.' };
    if (r.jump !== undefined && r.jump !== null && r.jump !== '') {
      if (!RULES.id.test(r.jump)) return { error: 'The jump host is not in the list.' };
      host.jump = r.jump;
    }
    const key = plain(r.key);
    if (key.type === 'file') {
      const file = text(key.path);
      if (!path.isAbsolute(file) || /["\r\n\0]|\$\{/.test(file)) return { error: 'The key file needs a full path.' };
      host.key = { type: 'file', path: file };
    } else {
      const parts = text(key.publicKey).split(/\s+/);
      const publicKey = parts.slice(0, 2).join(' ');
      if (!RULES.publicKey.test(publicKey)) return { error: 'Choose a key.' };
      host.key = { type: 'agent', publicKey, comment: (text(key.comment) || parts.slice(2).join(' ')).replace(/[\r\n\0]/g, ' ').slice(0, 120) };
    }
  }
  host.production = r.production === true;
  host.askEvery = typeof r.askEvery === 'boolean' ? r.askEvery : host.production;
  host.projects = r.projects === 'all' ? 'all' : (Array.isArray(r.projects) ? [...new Set(r.projects.filter((p) => typeof p === 'string' && path.isAbsolute(p)))].slice(0, 500) : []);
  return { host };
}

function createSshHosts(ctx) {
  const log = ctx.log || { info() {}, warn() {} };
  const globalBlob = () => plain(ctx.getGlobalSettings());
  const owner = (projectPath) => settingsOwnerPath(projectPath);
  const projectBlob = (projectPath) => plain(ctx.getProjectBlob(owner(projectPath)));
  const changed = () => { try { if (ctx.notifyChanged) ctx.notifyChanged(); } catch { /* a push is a courtesy */ } };

  /** The stored hosts that still pass the rules, with an id. */
  function list() {
    const raw = globalBlob().sshHosts;
    return (Array.isArray(raw) ? raw : []).map((r) => checkHost(r).host).filter((h) => h && h.id).slice(0, MAX_HOSTS);
  }

  const appliesTo = (host, projectPath) => host.projects === 'all' || host.projects.some((p) => pathKey(owner(p)) === pathKey(owner(projectPath)));
  const forProject = (projectPath) => list().filter((h) => appliesTo(h, projectPath));

  /** The host an agent named, among its project's only: another project's name and an unknown one give the same answer. */
  function find(projectPath, name) {
    const want = text(name).toLowerCase();
    return want ? forProject(projectPath).find((h) => h.name.toLowerCase() === want) || null : null;
  }

  function leadsThrough(all, host, id) {
    const seen = new Set();
    for (let next = host.jump; next && !seen.has(next); next = (all.find((h) => h.id === next) || {}).jump) {
      if (next === id) return true;
      seen.add(next);
    }
    return false;
  }

  const allowOf = (blob) => { const a = plain(blob.sshAccess).allow; return Array.isArray(a) ? a.filter((id) => RULES.id.test(id)) : []; };
  const isAllowed = (host, projectPath) => allowOf(projectBlob(projectPath)).includes(host.id) || allowOf(globalBlob()).includes(host.id);

  function folders(projectPath) {
    const f = plain(projectBlob(projectPath).sshAccess).folders;
    return Array.isArray(f) ? f.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : [];
  }

  function writeProject(projectPath, change) {
    const o = owner(projectPath);
    const blob = plain(ctx.getProjectBlob(o));
    const access = { ...plain(blob.sshAccess) };
    change(access);
    ctx.persistProjectBlob(o, { ...blob, sshAccess: access });
  }

  const guarded = (fn) => (...a) => {
    try { const r = fn(...a); if (r.ok) changed(); return r; } catch (err) {
      log.warn(`[ssh] the host list could not be written: ${(err && err.code) || (err && err.name)}`);
      return { ok: false, error: 'The change could not be saved.' };
    }
  };

  /** Add a host (no id) or replace one. */
  const save = guarded((raw) => {
    const { host, error } = checkHost(raw);
    if (error) return { ok: false, error };
    const all = list();
    const at = host.id ? all.findIndex((h) => h.id === host.id) : -1;
    if (host.id && at < 0) return { ok: false, error: 'That host is not in the list any more.' };
    if (all.some((h, i) => i !== at && h.name.toLowerCase() === host.name.toLowerCase())) return { ok: false, error: 'Another host has that name.' };
    if (at < 0 && all.length >= MAX_HOSTS) return { ok: false, error: 'The list is full.' };
    if (!host.id) host.id = `h-${crypto.randomBytes(6).toString('hex')}`;
    const behind = at >= 0 ? all.filter((h) => h.id !== host.id && leadsThrough(all, h, host.id)) : [];
    if (behind.length && host.kind !== 'own') return { ok: false, error: `"${behind[0].name}" uses it as its jump host, so it needs its own address.` };
    if (host.jump) {
      const seen = new Set([host.id]);
      for (let id = host.jump; id;) {
        const h = all.find((x) => x.id === id);
        if (!h || h.kind !== 'own') return { ok: false, error: 'A jump host must be in the list, with its own address.' };
        if (seen.has(id)) return { ok: false, error: 'The jump hosts lead in a circle.' };
        seen.add(id);
        id = h.jump;
      }
    }
    // Where a host leads is what the user allowed: a changed one asks again.
    const target = (h) => JSON.stringify([h.kind, h.alias, h.address, h.user, h.port, h.jump]);
    const moved = at >= 0 && target(all[at]) !== target(host);
    const again = new Set([host.id, ...behind.map((h) => h.id)]); // the way to a host behind it changed as well
    const next = all.slice();
    if (at < 0) next.push(host); else next[at] = host;
    const access = plain(globalBlob().sshAccess);
    ctx.mergeGlobalSettings({ sshHosts: next, ...(moved ? { sshAccess: { ...access, allow: allowOf(globalBlob()).filter((id) => !again.has(id)) } } : {}) });
    if (moved && ctx.projectOwners) for (const o of ctx.projectOwners()) if (allowOf(projectBlob(o)).some((id) => again.has(id))) writeProject(o, (a) => { a.allow = a.allow.filter((id) => !again.has(id)); });
    return { ok: true, id: host.id };
  });

  const remove = guarded((id) => {
    const all = list();
    const user = all.find((h) => h.jump === id);
    if (user) return { ok: false, error: `"${user.name}" uses it as its jump host.` };
    ctx.mergeGlobalSettings({ sshHosts: all.filter((h) => h.id !== id) });
    return { ok: true };
  });

  /** A project moved: the hosts that were for its old path are for the new one. */
  const projectMoved = guarded((from, to) => {
    const all = list();
    const old = pathKey(from);
    if (!all.some((h) => h.projects !== 'all' && h.projects.some((p) => pathKey(p) === old))) return { ok: false };
    ctx.mergeGlobalSettings({ sshHosts: all.map((h) => (h.projects === 'all' ? h : { ...h, projects: [...new Set(h.projects.map((p) => (pathKey(p) === old ? to : p)))] })) });
    return { ok: true };
  });

  /** "Always allow", or its end. `projectPath` null = everywhere. */
  const setAllowed = guarded(({ projectPath = null, id, on } = {}) => {
    if (!list().some((h) => h.id === id)) return { ok: false, error: 'That host is not in the list any more.' };
    const next = (allow) => { const rest = allow.filter((x) => x !== id); return on === false ? rest : [...rest, id]; };
    if (projectPath) writeProject(projectPath, (a) => { a.allow = next(allowOf(projectBlob(projectPath))); });
    else ctx.mergeGlobalSettings({ sshAccess: { ...plain(globalBlob().sshAccess), allow: next(allowOf(globalBlob())) } });
    return { ok: true };
  });

  const setFolder = guarded(({ projectPath, folder, on } = {}) => {
    if (!projectPath || typeof folder !== 'string' || !path.isAbsolute(folder)) return { ok: false, error: 'Choose a folder.' };
    if (on !== false && path.parse(folder).root === path.resolve(folder)) return { ok: false, error: 'A whole drive cannot be added.' };
    writeProject(projectPath, (a) => {
      const rest = folders(projectPath).filter((f) => f !== folder);
      a.folders = on === false ? rest : [...rest, folder].slice(0, 50);
    });
    return { ok: true };
  });

  /** The program and the agent of this machine (the settings keys `sshPath` and `sshAgent`). */
  const setProgram = guarded((raw) => {
    const next = {};
    for (const key of ['sshPath', 'sshAgent']) {
      if (raw && raw[key] !== undefined) {
        const v = text(raw[key]);
        if (/[\r\n\0]/.test(v) || (key === 'sshPath' && v && (!path.isAbsolute(v) || /^[\\/]{2}/.test(v)))) return { ok: false, error: 'That needs a full path on this computer.' };
        next[key] = v;
      }
    }
    ctx.mergeGlobalSettings(next);
    return { ok: true };
  });

  return { list, forProject, find, isAllowed, folders, save, remove, setAllowed, setFolder, setProgram, projectMoved, isAllowedEverywhere: (host) => allowOf(globalBlob()).includes(host.id), byId: (id) => list().find((h) => h.id === id) || null };
}

module.exports = { createSshHosts, checkHost, RULES };
