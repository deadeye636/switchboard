'use strict';
// A value against a JSON Schema, for `test/codex-app-server-schema.test.js` (#734): the keywords Codex' generated schema
// uses, and a throw on any other, so a schema that grows a new one is a red test rather than a check that stopped looking.
//
// Stricter than JSON Schema in one way: a field the schema does not name is an ERROR unless it says `additionalProperties`.
// The generated schema names every field the server reads, so one of ours it does not name is a typo or a field this
// version lacks, and the server would ignore it in silence.

const KNOWN = new Set(['$ref', 'type', 'enum', 'properties', 'required', 'additionalProperties', 'items', 'oneOf', 'anyOf', 'allOf',
  'minimum', 'minLength', 'format']); // `format` is a hint ("uint32") and is not checked

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
function isType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  return typeOf(value) === type;
}

/**
 * @returns {{ errors: string[], used: Set<string> }} `used` names each `Definition.field` the value sets.
 */
function validate(schema, value, definitions) {
  const used = new Set();

  // One schema against one value. `seen` collects the field names the schema (and whatever it refers to) knows, so the
  // unknown ones are judged once per VALUE: a union's branch does not know its siblings' fields.
  function check(s, v, at, seen, name) {
    if (s === true || Object.keys(s).length === 0) { seen.all = true; return []; } // anything goes
    if (s === false) return [`${at}: not allowed`];
    for (const key of Object.keys(s)) {
      if (!KNOWN.has(key)) throw new Error(`the schema uses "${key}", which test/helpers/json-schema.js does not know`);
    }
    const errors = [];
    if (s.$ref) {
      if (!definitions[s.$ref]) throw new Error(`the extract has no definition ${s.$ref}`);
      errors.push(...check(definitions[s.$ref], v, at, seen, s.$ref));
    }
    if (s.type !== undefined && ![].concat(s.type).some(t => isType(v, t))) {
      return [...errors, `${at}: ${typeOf(v)}, not ${[].concat(s.type).join(' or ')}`];
    }
    if (s.enum && !s.enum.includes(v)) errors.push(`${at}: ${JSON.stringify(v)} is none of ${s.enum.join(', ')}`);
    if (s.minimum !== undefined && typeof v === 'number' && v < s.minimum) errors.push(`${at}: below ${s.minimum}`);
    if (s.minLength !== undefined && typeof v === 'string' && v.length < s.minLength) errors.push(`${at}: too short`);
    if (Array.isArray(v) && s.items !== undefined) v.forEach((item, i) => errors.push(...checkValue(s.items, item, `${at}[${i}]`)));
    if (typeOf(v) === 'object') {
      const own = s.properties || {};
      for (const r of s.required || []) if (!(r in v)) errors.push(`${at}.${r}: missing`);
      for (const [key, field] of Object.entries(own)) {
        seen.add(key);
        if (!(key in v)) continue;
        if (name) used.add(`${name}.${key}`);
        errors.push(...checkValue(field, v[key], `${at}.${key}`));
      }
      const rest = s.additionalProperties;
      const extra = Object.keys(v).filter(k => !(k in own));
      if (rest === false) errors.push(...extra.map(k => `${at}.${k}: not allowed`));
      else if (rest !== undefined) {
        seen.all = true;
        if (rest !== true) for (const k of extra) errors.push(...checkValue(rest, v[k], `${at}.${k}`));
      }
    }
    for (const part of s.allOf || []) errors.push(...check(part, v, at, seen, name));
    for (const union of [s.oneOf, s.anyOf]) {
      if (!union) continue;
      let best = null;
      let matched = false;
      for (const branch of union) {
        const known = new Set();
        const found = check(branch, v, at, known, name);
        if (found.length) { if (!best || found.length < best.length) best = found; continue; }
        matched = true;
        for (const k of known) seen.add(k);
        if (known.all) seen.all = true;
      }
      if (!matched) errors.push(...(best || [`${at}: no branch`]));
    }
    return errors;
  }

  function checkValue(s, v, at) {
    const seen = new Set();
    const errors = check(s, v, at, seen, null);
    if (!errors.length && typeOf(v) === 'object' && !seen.all) {
      for (const key of Object.keys(v)) if (!seen.has(key)) errors.push(`${at}.${key}: no such field`);
    }
    return errors;
  }

  return { errors: checkValue(schema, value, '$'), used };
}

module.exports = { validate };
