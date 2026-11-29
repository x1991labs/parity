// The generator: a seed and a case number give one case, always the same one.
//
// A case is a small API definition (as data: resources, their members, who may ask, how
// errors look), the relation in which it is served as two environments, and where the
// scenarios come from. `dims` names every choice, and failures are grouped by it.
//
// Coverage: case n is made to cover one value of one dimension (dimension n mod D, value
// (n div D) mod its number of values), and everything else is drawn. So every value of every
// dimension occurs within D times the longest list of values, whatever the seed.
import { CONSTRAINTS, DIMENSIONS, dimension, invalid } from './dimensions.mjs';
import { base62, hex, int, pick, stream, weighted } from './rng.mjs';

const POOL = [
  ['users', 'user', 'usr'], ['projects', 'project', 'prj'], ['tasks', 'task', 'tsk'], ['orders', 'order', 'ord'],
  ['devices', 'device', 'dev'], ['notes', 'note', 'nte'], ['teams', 'team', 'tm'], ['invoices', 'invoice', 'inv'],
];
const ROLE_NAMES = ['owner', 'author', 'assignee', 'creator'];
const TIME_NAMES = {
  'time-named': { stored: 'created_at', 'at-reset': 'updated_at', request: 'server_time', refreshed: 'generated_at', expiry: 'expires_at', 'period-start': 'window_started_at' },
  other: { stored: 'opened', 'at-reset': 'revision', request: 'mark', refreshed: 'snapshot', expiry: 'lease', 'period-start': 'window' },
};

/** What must be pinned beside `name=value` for the dimension to apply, each choice drawn from `rand`. */
function prerequisites(name, value, rand, seen = new Set()) {
  if (seen.has(name)) return {};
  seen.add(name);
  const d = dimension(name);
  const needs = typeof d.requires === 'function' ? d.requires(value) : d.requires ?? {};
  let pins = {};
  for (const [other, wanted] of Object.entries(needs)) {
    const chosen = Array.isArray(wanted) ? pick(rand, wanted) : wanted;
    pins = { ...prerequisites(other, chosen, rand, seen), ...pins, [other]: chosen };
  }
  return pins;
}

/** One draw of every dimension, the pinned ones as pinned. Null when the draw is not a possible case. */
function draw(seed, id, pins, attempt) {
  const dims = {};
  for (const d of DIMENSIONS) {
    const applies = d.when ? d.when(dims) : true;
    if (d.name in pins) dims[d.name] = pins[d.name];
    else if (!applies) dims[d.name] = '-';
    else {
      // A value that a constraint rules out against something already decided is not drawn.
      const open = d.values.filter((v) => !CONSTRAINTS.some(([a, as, b, bs]) => (a === d.name && as.includes(v) && b in pins && bs.includes(pins[b])) || (b === d.name && bs.includes(v) && as.includes(dims[a] ?? pins[a]))));
      if (open.length === 0) return null;
      const weights = open.map((v) => d.weights?.[d.values.indexOf(v)] ?? 1);
      dims[d.name] = weighted(stream(seed, id, 'dimension', d.name, attempt), open, weights);
    }
  }
  return invalid(dims) ? null : dims;
}

/**
 * The case `id` of `seed`. `pins` fixes dimensions by hand (`{ id_form: 'prefixed' }`); a pinned
 * case is another case than the unpinned one of the same number, and its command says so.
 */
export function makeCase(seed, id, pins = {}) {
  for (const [name, value] of Object.entries(pins)) {
    const d = dimension(name);
    if (!d) throw new Error(`no dimension is called ${name}`);
    if (value !== '-' && !d.values.includes(value)) throw new Error(`${name} has no value ${value} (it has: ${d.values.join(', ')})`);
  }
  const focusOn = DIMENSIONS[id % DIMENSIONS.length];
  const focusValue = focusOn.values[Math.floor(id / DIMENSIONS.length) % focusOn.values.length];
  const covered = { ...prerequisites(focusOn.name, focusValue, stream(seed, id, 'requires')), [focusOn.name]: focusValue };
  // What was pinned by hand wins over what the case would have covered.
  const clash = Object.keys(pins).some((name) => name in covered && covered[name] !== pins[name]);
  let dims = null;
  let focus = null;
  if (!clash) {
    for (let attempt = 0; attempt < 200 && !dims; attempt++) dims = draw(seed, id, { ...covered, ...pins }, attempt);
    if (dims) focus = `${focusOn.name}=${focusValue}`;
  }
  for (let attempt = 0; attempt < 400 && !dims; attempt++) dims = draw(seed, id, pins, attempt);
  if (!dims) throw new Error(`no case can be made with ${JSON.stringify(pins)}: the pinned values exclude each other`);
  return { seed, id, pins, focus, dims, ...build(dims, seed, id) };
}

// ───────────────────────────── from dimensions to a definition ─────────────────────────────

function build(dims, seed, id) {
  const rand = stream(seed, id, 'definition');
  const count = Number(dims.resources);
  const pool = [...POOL];
  const chosen = [];
  for (let i = 0; i < count; i++) chosen.push(pool.splice(int(rand, pool.length), 1)[0]);
  const idLength = dims.id_form === 'prefixed' ? pick(rand, [6, 8, 10, 14]) : dims.id_form === 'hex-short' ? pick(rand, [6, 8]) : 0;
  const key = dims.id_form === 'slug' ? 'slug' : dims.id_form === 'email' ? 'email' : 'id';
  const role = pick(rand, ROLE_NAMES);
  const refFlavour = { rest: pick(rand, [true, false]) };
  const createStatus = pick(rand, [201, 201, 201, 200]);
  const period = pick(rand, [2000, 5000, 10000]);
  const numbering = { offset: pick(rand, [1, 1, 2, 10]) };

  const resources = chosen.map(([name, kind, prefix], index) => {
    const idTags = [`id_form=${dims.id_form}`, `identifiers=${dims.identifiers}`];
    const members = [{ name: key, role: 'identifier', tags: idTags }];
    members.push({ name: 'name', role: 'plain', type: 'text', tags: ['member=plain'] });
    members.push({ name: 'count', role: 'plain', type: 'int', tags: ['member=plain'] }, { name: 'active', role: 'plain', type: 'bool', tags: ['member=plain'] });
    if (index === 0 && dims.second_id !== 'none') members.push({ name: 'code', role: 'second_id', variant: dims.second_id, tags: [`second_id=${dims.second_id}`] });
    if (dims.self_ref !== 'none') {
      const names = { member: 'handle', link: 'self', 'absolute-link': 'url', 'file-link': 'avatar', label: 'label' };
      members.push({ name: names[dims.self_ref], role: 'self', variant: dims.self_ref, tags: [`self_ref=${dims.self_ref}`, ...idTags] });
    }
    let ref = null;
    if (index > 0 && dims.ref_name !== 'none' && dims.ref_name !== '-') {
      const target = chosen[0];
      const noun = dims.ref_name === 'kind' ? target[1] : dims.ref_name === 'role' ? role : null;
      const carrier = dims.ref_carrier;
      const memberName = {
        member: noun ? `${noun}_id` : 'ref',
        object: noun ?? 'target',
        link: noun ? `${noun}_url` : 'href',
        'file-link': noun ? `${noun}_avatar` : 'image',
        text: noun ? `${noun}_note` : 'remark',
      }[carrier];
      // A create names the resource it refers to under the kind's own name, whatever the answer calls it.
      ref = { to: target[0], style: dims.ref_name, carrier, member: memberName, input: `${target[1]}_id` };
      members.push({ name: memberName, role: 'reference', to: target[0], carrier, style: dims.ref_name, tags: [`ref_name=${dims.ref_name}`, `ref_carrier=${carrier}`, ...idTags] });
    }
    if (dims.time_form !== 'none') {
      members.push({
        name: TIME_NAMES[dims.time_name][dims.time_role], role: 'time', form: dims.time_form, behaviour: dims.time_role, period,
        tags: [`time_form=${dims.time_form}`, `time_role=${dims.time_role}`, `time_name=${dims.time_name}`],
      });
    }
    if (index === 0 && dims.secret !== 'none') {
      const tags = [`secret=${dims.secret}`];
      if (dims.secret === 'named-shared' || dims.secret === 'named-installation') members.push({ name: 'api_key', role: 'secret', variant: dims.secret, tags });
      if (dims.secret === 'nested-object') members.push({ name: 'token', role: 'secret', variant: dims.secret, tags });
      if (dims.secret === 'echoed') members.push({ name: 'api_key', role: 'secret', variant: dims.secret, tags }, { name: 'memo', role: 'secret', variant: 'echo', tags });
      if (dims.secret === 'innocent-only') members.push({ name: 'ref_code', role: 'secret', variant: dims.secret, tags });
      if (dims.secret === 'credential-echo') members.push({ name: 'seen_by', role: 'secret', variant: dims.secret, tags });
    }
    if (index === 0 && dims.installation_value === 'path') members.push({ name: 'data_dir', role: 'installation', variant: 'path', tags: ['installation_value=path'] });
    if (index === 0 && dims.installation_value === 'memory') members.push({ name: 'memory_mb', role: 'installation', variant: 'memory', tags: ['installation_value=memory'] });
    if (index === 0 && dims.random_member !== 'none') members.push({ name: dims.random_member === 'few' ? 'shard' : 'variant', role: 'random', values: dims.random_member === 'few' ? ['a', 'b', 'c'] : ['x', 'y'], tags: [`random_member=${dims.random_member}`] });
    const main = index === count - 1;
    if (main && dims.writes === 'full') members.push({ name: 'archived', role: 'plain', type: 'flag', tags: ['member=plain'] });
    return {
      name, kind, prefix, index,
      parent: index === 1 && dims.nested === 'child' ? chosen[0][0] : null,
      key, idForm: dims.id_form, idLength, scope: dims.identifiers, numbering,
      rows: Number(dims.rows), envelope: dims.envelope, members, ref, refFlavour,
      create: dims.writes !== 'none' ? { echo: dims.create_echo, status: createStatus } : null,
      update: main && (dims.writes === 'create-update' || dims.writes === 'full'),
      remove: main && dims.writes === 'full',
      action: main && dims.writes === 'full' ? 'archive' : null,
    };
  });

  const secret = (label, prefix, length) => `${prefix}${base62(stream(seed, id, 'credential', label), length)}`;
  const credentialsOf = (env) => ({
    token: secret(`${env} token`, 'tok_', 24),
    key: secret(`${env} key`, 'key_', 24),
    user: 'ci-runner',
    password: secret(`${env} password`, 'pw', 22),
    cookie: hex(stream(seed, id, 'credential', `${env} cookie`), 32),
  });
  // One variable serves both environments where `init` writes the configuration from a flag.
  const single = dims.source === 'openapi-served' && (dims.auth === 'bearer' || dims.auth === 'header-key');
  const configured = { baseline: credentialsOf('baseline'), candidate: single ? credentialsOf('baseline') : credentialsOf('candidate') };
  const rotated = (c) => ({ ...c, token: `${c.token}R0`, key: `${c.key}R0`, password: `${c.password}R0`, cookie: `${c.cookie}00` });
  const wrongIn = dims.relation === 'credentials' ? (dims.wrong === 'both' ? ['baseline', 'candidate'] : [dims.wrong]) : [];
  const expected = { baseline: wrongIn.includes('baseline') ? rotated(configured.baseline) : configured.baseline, candidate: wrongIn.includes('candidate') ? rotated(configured.candidate) : configured.candidate };

  const restricted = dims.restricted === 'one-401' ? ['/audit'] : dims.restricted === 'two-401' || dims.restricted === 'two-403' ? ['/audit', '/admin/settings'] : [];
  const def = {
    resources,
    summary: dims.singleton === 'summary',
    absent: dims.absent,
    served: dims.source === 'openapi-served',
    auth: {
      kind: dims.auth, protected: dims.auth === 'none' ? 'none' : dims.protected, errorStyle: dims.auth === 'none' ? '401' : dims.auth_error,
      restricted, restrictedStatus: dims.restricted === 'two-403' ? 403 : 401,
      names: { header: 'X-Api-Key', query: 'api_key', cookie: 'session' },
    },
  };

  let fault = null;
  if (dims.relation === 'fault') {
    const holder = resources.find((r) => r.ref) ?? resources[0];
    const wantsReference = dims.fault_kind === 'swap_reference' || dims.fault_target === 'reference';
    // A secret is a member of the first resource; a reference, of the one that holds it; a create is of the last.
    const resource = dims.fault_target === 'secret' ? resources[0] : wantsReference ? holder : dims.fault_op === 'create' ? resources[resources.length - 1] : pick(rand, resources);
    const target = dims.fault_kind === 'swap_reference' ? 'reference' : dims.fault_kind === 'fresh_identifier' ? pick(rand, wantsReference || resource.ref ? ['identifier', 'reference'] : ['identifier']) : dims.fault_kind === 'shift_time' ? 'time' : dims.fault_target === '-' ? 'any' : dims.fault_target;
    fault = { kind: dims.fault_kind, on: dims.fault_op, resource: resource.name, target, leaf: int(rand, 1000) };
  }
  const standin = dims.relation === 'standin' ? { kind: dims.standin.replace('both-', 'same-'), both: dims.standin.startsWith('both-') } : null;
  return { def, relation: { kind: dims.relation, fault, standin, wrong: wrongIn }, state: dims.state, source: { kind: dims.source, expect: dims.expect === '-' ? 'none' : dims.expect }, credentials: { configured, expected, single } };
}

// ───────────────────────────── helpers over a definition ─────────────────────────────

const singular = (r) => `${r.kind}Id`;

/** The address of a resource's list and of one item, as templates. */
export function addresses(def, resource) {
  const parent = resource.parent ? def.resources.find((r) => r.name === resource.parent) : null;
  const list = parent ? `/${parent.name}/{${singular(parent)}}/${resource.name}` : `/${resource.name}`;
  return { list, item: `${list}/{${singular(resource)}}`, parent };
}

/** Every operation the definition serves: `{ method, template, kind, resource, protected, restricted }`. */
export function operations(def) {
  const ops = [];
  const guarded = (method, resource) => {
    if (def.auth.kind === 'none') return false;
    if (def.auth.protected === 'all') return true;
    if (def.auth.protected === 'writes-only') return method !== 'GET';
    return method !== 'GET' || resource.index !== 0; // mixed: the reads of the first resource answer anyone
  };
  for (const resource of def.resources) {
    const { list, item } = addresses(def, resource);
    const add = (method, template, kind) => ops.push({ method, template, kind, resource: resource.name, protected: guarded(method, resource), restricted: false });
    add('GET', list, 'list');
    add('GET', item, 'item');
    if (resource.create) add('POST', list, 'create');
    if (resource.update) { add('PUT', item, 'put'); add('PATCH', item, 'patch'); }
    if (resource.remove) add('DELETE', item, 'delete');
    if (resource.action) add('POST', `${item}/${resource.action}`, 'action');
  }
  if (def.summary) ops.push({ method: 'GET', template: '/summary', kind: 'summary', resource: def.resources[0].name, protected: def.auth.kind !== 'none' && def.auth.protected === 'all', restricted: false });
  for (const template of def.auth.restricted) ops.push({ method: 'GET', template, kind: 'restricted', resource: null, protected: true, restricted: true });
  return ops;
}

/** The operation a concrete request belongs to, with the values of its path parameters; null when the definition serves no such route. */
export function matchOperation(def, method, path) {
  const segments = path.split('/').filter(Boolean);
  for (const op of operations(def)) {
    if (op.method !== method) continue;
    const parts = op.template.split('/').filter(Boolean);
    if (parts.length !== segments.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length && ok; i++) {
      if (parts[i].startsWith('{')) {
        try { params[parts[i].slice(1, -1)] = decodeURIComponent(segments[i]); } catch { params[parts[i].slice(1, -1)] = segments[i]; }
      } else ok = parts[i] === segments[i];
    }
    if (ok) return { ...op, params };
  }
  return null;
}

/** `relation=fault fault_kind=...`: the dimensions that apply, in the table's order. */
export const describe = (dims) => DIMENSIONS.filter((d) => dims[d.name] !== '-').map((d) => `${d.name}=${dims[d.name]}`).join(' ');

/** Whether a case passes `--dims a=b,c=d|e` (every name must have one of its values). */
export function matches(dims, filter) {
  return filter.every(([name, values]) => values.includes(dims[name]));
}

export function parseFilter(text) {
  if (!text) return [];
  return text.split(',').filter(Boolean).map((part) => {
    const [name, values] = part.split('=');
    if (!dimension(name) || values === undefined) throw new Error(`--dims: ${part} is not dimension=value (dimensions: ${DIMENSIONS.map((d) => d.name).join(', ')})`);
    return [name, values.split('|')];
  });
}
