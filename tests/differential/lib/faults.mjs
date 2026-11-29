// Faults planted in the candidate's answers. The kinds are those of the evaluation rig
// (scripts/eval/harness.mjs), written again here so that the harness depends on nothing but
// itself: a member dropped, set to null, changed in type, changed in value; a list one shorter;
// another status; a reference swapped for another existing resource; an identifier replaced by
// one that exists nowhere; a time moved by three days.
//
// Unlike the rig, which sits in front of an application it knows nothing about, the planter
// knows the definition: a fault can be aimed at a member by its role (the identifier, a
// reference, a time, a plain member), in whatever form the definition gives it.
import { parseTime, renderTime } from './values.mjs';

export const FAULT_KINDS = ['drop_field', 'null_field', 'type_change', 'value_change', 'array_truncate', 'status_change', 'swap_reference', 'fresh_identifier', 'shift_time'];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const THREE_DAYS = 3 * 86_400_000;

/** Every scalar leaf of a JSON value, as a path of keys and indexes. */
export function leaves(value, at = []) {
  if (Array.isArray(value)) return value.flatMap((item, i) => leaves(item, [...at, i]));
  if (value !== null && typeof value === 'object') return Object.keys(value).flatMap((key) => leaves(value[key], [...at, key]));
  return [at];
}
const parentOf = (root, at) => at.slice(0, -1).reduce((node, key) => node[key], root);
export const pathText = (at) => `$${at.map((k) => (typeof k === 'number' ? `[${k}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`)).join('')}`;

/** The member of `resource` a leaf belongs to: the first key on its path that names one. */
export function memberAt(resource, at) {
  for (let i = 0; i < at.length; i++) {
    if (typeof at[i] !== 'string') continue;
    const member = resource.members.find((m) => m.name === at[i]);
    if (member) return { member, rest: at.slice(i + 1) };
  }
  return null;
}

const roleOf = (found) => {
  if (!found) return 'envelope';
  const { member, rest } = found;
  if (member.role === 'second_id') return 'identifier';
  // Of a reference written as an object, only its `id` is the reference.
  if (member.role === 'reference' && member.carrier === 'object') return rest[rest.length - 1] === 'id' ? 'reference' : 'plain';
  return member.role;
};

const freshOf = (value) => (typeof value === 'number' ? value + 1_000_003 : UUID.test(String(value)) ? String(value).replace(/[0-9a-f]{12}$/i, 'facade00beef') : `${value}9z`);

/** `text` with the identifier `from` replaced by `to`, where `from` stands as a whole word. Null when it is not there. */
function replaceIdentifier(value, from, to) {
  if (typeof value === 'number') return value === from ? to : null;
  const text = String(value);
  const needle = String(from);
  const at = text.indexOf(needle);
  if (at < 0) return null;
  return text.slice(0, at) + String(to) + text.slice(at + needle.length);
}

/**
 * The leaf of an answer a fault acts on: `{ at, found, value }` with the value it holds there.
 * Null for the kinds that have no leaf (another status, a shorter list) and where the answer
 * gives the fault nothing to act on. The same answer gives the same leaf in both environments,
 * which is how the harness knows what the baseline held where the candidate was altered.
 */
export function aim(fault, body, resource) {
  if (fault.kind === 'status_change' || fault.kind === 'array_truncate') return null;
  if (body === null || typeof body !== 'object') return null;
  const wanted = fault.target ?? 'any';
  const candidates = leaves(body).map((at) => ({ at, found: memberAt(resource, at) })).filter(({ found }) => wanted === 'any' || roleOf(found) === wanted);
  if (candidates.length === 0) return null;
  const { at, found } = candidates[fault.leaf % candidates.length];
  return { at, found, value: parentOf(body, at)[at[at.length - 1]] };
}

/**
 * Which datum a leaf is: the resource, the ordinal of the row it belongs to and the member,
 * whatever the envelope and whatever identifier the row has in this environment. `rows` are
 * the rows of the answer in the order they were rendered.
 */
export function datumOf(resource, rows, at) {
  const i = at.findIndex((key) => typeof key === 'string' && resource.members.some((m) => m.name === key));
  if (i < 0) return `${resource.name}:${pathText(at)}`;
  const before = at.slice(0, i);
  const index = before.find((key) => typeof key === 'number');
  const row = index !== undefined ? rows[index] : rows.find((r) => before.includes(String(r.id))) ?? (rows.length === 1 ? rows[0] : undefined);
  return `${resource.name}#${row ? row.n : '?'}:${pathText(at.slice(i))}`;
}

/**
 * Applies `fault` to one answer of the candidate. `context` gives the resource the answer is
 * about and `identifiers(name)`, the identifiers that resource has now. Returns the altered
 * status and body with where it was applied and what the leaf held before and holds after, or
 * null when this answer gives the fault nothing to act on.
 */
export function applyFault(fault, status, body, context) {
  if (fault.kind === 'status_change') return { status: status === 200 ? 202 : 200, body, path: 'status', tags: [], at: null };
  if (body === null || typeof body !== 'object') return null;
  const { resource } = context;
  if (fault.kind === 'array_truncate') {
    const find = (node, at) => {
      if (Array.isArray(node)) return node.length > 0 ? { node, at } : null;
      if (node !== null && typeof node === 'object') for (const key of Object.keys(node)) {
        const found = find(node[key], [...at, key]);
        if (found) return found;
      }
      return null;
    };
    const list = find(body, []);
    if (!list) return null;
    list.node.pop();
    return { status, body, path: pathText(list.at), tags: [], at: null };
  }

  const aimed = aim(fault, body, resource);
  if (!aimed) return null;
  const { at, found, value } = aimed;
  const parent = parentOf(body, at);
  const key = at[at.length - 1];
  const done = () => ({ status, body, path: pathText(at), tags: found?.member.tags ?? [], member: found?.member.name ?? null, at, before: value, after: fault.kind === 'drop_field' ? undefined : parent[key] });

  switch (fault.kind) {
    case 'drop_field':
      if (Array.isArray(parent)) parent.splice(key, 1);
      else delete parent[key];
      return done();
    case 'null_field':
      if (value === null) return null;
      parent[key] = null;
      return done();
    case 'type_change':
      parent[key] = typeof value === 'string' ? 0 : String(value);
      return done();
    case 'value_change':
      parent[key] = typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : `${value ?? ''}x`;
      return done();
    case 'shift_time': {
      const form = found?.member.form;
      const instant = form ? parseTime(value, form) : null;
      if (instant === null) return null;
      parent[key] = renderTime(instant - THREE_DAYS, form);
      return done();
    }
    case 'fresh_identifier': {
      if (value === null || value === undefined) return null;
      const member = found?.member;
      if (member && (member.role === 'reference' || member.role === 'self') && member.carrier !== 'member' && member.variant !== 'member' && member.carrier !== 'object') {
        // The identifier stands inside a link or a text: replace it there.
        const of = member.role === 'self' ? resource.name : member.to;
        const held = context.identifiers(of).find((id) => String(value).includes(String(id)));
        if (held === undefined) return null;
        parent[key] = replaceIdentifier(value, held, freshOf(held));
      } else parent[key] = freshOf(value);
      return done();
    }
    case 'swap_reference': {
      const member = found?.member;
      if (!member || member.role !== 'reference') return null;
      const all = context.identifiers(member.to);
      const held = all.filter((id) => (typeof value === 'number' ? value === id : String(value).includes(String(id)))).sort((x, y) => String(y).length - String(x).length)[0];
      const other = all.find((id) => id !== held && !String(id).includes(String(held)) && !String(held).includes(String(id)));
      if (held === undefined || other === undefined) return null;
      const swapped = replaceIdentifier(value, held, other);
      if (swapped === null) return null;
      parent[key] = swapped;
      return done();
    }
    default:
      throw new Error(`no fault kind ${fault.kind}`);
  }
}
