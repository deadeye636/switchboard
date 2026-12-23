// browser-address.js — what an address is to the built-in browser (#952, spec 52 E2, E8 to E10).
//
// Pure. Main decides with it whether a page may open; the settings page reads what somebody types into a list with the
// same rules, so an entry can never look right there and match nothing here. Loaded by the renderer as a classic script
// (globals) and by main and the tests through `module.exports`.

/**
 * -> { kind, url, entry }
 *   local    this machine: localhost, *.localhost, 127.0.0.0/8, [::1]
 *   web      any other http(s) address
 *   blank    about:blank
 *   refused  everything else (`file:`, `javascript:`, a text that is no address)
 * `entry` is the host, with its port when that is not the scheme's own: what the lists hold and what a question names.
 */
function browserAddress(text) {
  const refused = { kind: 'refused', url: '', entry: '' };
  let raw = typeof text === 'string' ? text.trim() : '';
  if (!raw || raw.length > 8192) return refused;
  if (raw === 'about:blank') return { kind: 'blank', url: raw, entry: '' };
  // `localhost:3000` reads as a scheme to `URL`, so a bare host gets one first.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && /^(\[[0-9a-f:]+\]|[^\s/:?#@]+)(:\d+)?([/?#]|$)/i.test(raw)) {
    const bare = browserAddress(`http://${raw}`);
    if (bare.kind === 'local') return bare;
    raw = `https://${raw}`;
  }
  let url;
  try { url = new URL(raw); } catch { return refused; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return refused;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return refused;
  const local = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
  return { kind: local ? 'local' : 'web', url: url.href, entry: host + (url.port ? `:${url.port}` : '') };
}

/** A stored value as the two lists; anything malformed is an empty list, an entry that is no address is dropped. */
function browserLists(value) {
  const read = (list) => (Array.isArray(list) ? list.filter((e) => typeof e === 'string' && e && browserAddress(e).entry === e) : []);
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { allow: read(v.allow), block: read(v.block) };
}

/** `blocked` | `allowed` | `local` | `ask` | `refused` for a parsed address. The project's lists come before the global ones. */
function browserVerdict(address, projectLists, globalLists) {
  if (!address || address.kind === 'refused') return 'refused';
  if (address.kind === 'blank') return 'local';
  for (const lists of [browserLists(projectLists), browserLists(globalLists)]) {
    if (lists.block.includes(address.entry)) return 'blocked';
    if (lists.allow.includes(address.entry)) return 'allowed';
  }
  return address.kind === 'local' ? 'local' : 'ask';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { browserAddress, browserLists, browserVerdict };
}
