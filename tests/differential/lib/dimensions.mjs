// The dimensions of the generator: everything a generated case can vary in, as data.
//
// A case is one value per dimension. `-` means the dimension does not apply to the case (a
// fault kind where nothing is planted, the form of a time where there is none). Failures are
// grouped by these values, so a dimension is worth adding exactly when "it happens with X and
// not with Y" is something one would want to read in the result.
//
// Each entry:
//   name      what it is called in `dims`, in `--dims name=value` and in the groups
//   values    its values
//   weights   how often each is drawn when nothing pins it (default: equally)
//   when      (dims) => whether it applies, given the values of the dimensions before it
//   requires  what must be pinned as well for it to apply, when a case is made to cover one
//             of its values: { dimension: value | [values to choose from] }, or a function of
//             the value that returns such an object
//
// CONSTRAINTS lists combinations that cannot make a case (a time shifted where there is no
// time). A draw that meets one is thrown away and drawn again.
//
// To add a dimension: add an entry here, read `dims.<name>` where the definition is built
// (`build` in generate.mjs) or where it is served (server.mjs), and name it in the tags of the
// member or route it shapes if failures should be grouped by it locally (see `tags` there).
// Nothing else needs to know. The draws of the other dimensions do not move: each dimension
// has a stream of its own.

const FAULT_FIELD_KINDS = ['drop_field', 'null_field', 'type_change', 'value_change'];
const some = (...values) => values;

export const DIMENSIONS = [
  // How the two environments stand to each other.
  { name: 'relation', values: ['identical', 'fault', 'standin', 'credentials'], weights: [34, 34, 14, 18] },
  { name: 'fault_kind', values: [...FAULT_FIELD_KINDS, 'array_truncate', 'status_change', 'swap_reference', 'fresh_identifier', 'shift_time'], when: (d) => d.relation === 'fault', requires: { relation: 'fault' } },
  { name: 'fault_op', values: ['list', 'item', 'create'], weights: [5, 3, 2], when: (d) => d.relation === 'fault', requires: { relation: 'fault' } },
  { name: 'fault_target', values: ['any', 'identifier', 'reference', 'time', 'plain', 'secret'], weights: [2, 2, 2, 2, 1, 1], when: (d) => d.relation === 'fault' && FAULT_FIELD_KINDS.includes(d.fault_kind), requires: { relation: 'fault', fault_kind: FAULT_FIELD_KINDS } },
  { name: 'standin', values: ['empty-json', 'page', 'same-404', 'same-500', 'both-404', 'both-500'], weights: [2, 2, 2, 1, 3, 1], when: (d) => d.relation === 'standin', requires: (value) => (value === 'both-404' ? { relation: 'standin', source: some('requests', 'workflow'), expect: some('negative', 'all') } : { relation: 'standin' }) },
  { name: 'wrong', values: ['candidate', 'baseline', 'both'], when: (d) => d.relation === 'credentials', requires: { relation: 'credentials' } },

  // Where the identifiers and the state come from.
  { name: 'identifiers', values: ['shared', 'installation'] },
  { name: 'state', values: ['fresh', 'reset', 'kept'], weights: [6, 3, 1] },

  // Where the scenarios come from.
  { name: 'source', values: ['openapi-served', 'openapi-file', 'curl', 'har', 'postman', 'requests', 'workflow'], weights: [5, 2, 2, 2, 2, 3, 3] },
  { name: 'expect', values: ['none', 'negative', 'all'], when: (d) => d.source === 'requests' || d.source === 'workflow', requires: { source: some('requests', 'workflow') } },

  // Who may ask, and what a refusal looks like.
  { name: 'auth', values: ['none', 'bearer', 'header-key', 'query-key', 'basic', 'cookie', 'two-part'], weights: [6, 3, 2, 2, 2, 2, 3] },
  { name: 'protected', values: ['all', 'writes-only', 'mixed'], weights: [3, 1, 2], when: (d) => d.auth !== 'none', requires: { auth: some('bearer', 'header-key', 'two-part') } },
  { name: 'restricted', values: ['none', 'one-401', 'two-401', 'two-403'], weights: [5, 1, 2, 1], when: (d) => d.auth !== 'none', requires: { auth: some('bearer', 'header-key', 'two-part') } },
  { name: 'auth_error', values: ['401', '403', 'redirect', '200-error', 'empty-200'], weights: [5, 2, 2, 1, 1], when: (d) => d.auth !== 'none', requires: { auth: some('bearer', 'header-key', 'basic') } },
  { name: 'absent', values: ['404', '404-path', '404-bare', '200-error', 'empty-200'], weights: [5, 2, 2, 1, 1] },

  // The shape of the API.
  { name: 'resources', values: ['1', '2', '3'], weights: [3, 4, 2] },
  { name: 'nested', values: ['none', 'child'], weights: [2, 1], when: (d) => d.resources !== '1', requires: { resources: some('2', '3') } },
  { name: 'rows', values: ['2', '4', '9'], weights: [3, 3, 1] },
  { name: 'id_form', values: ['int-small', 'int-large', 'uuid', 'ulid', 'prefixed', 'hex-short', 'slug', 'email'], weights: [3, 1, 2, 1, 3, 3, 1, 1] },
  { name: 'envelope', values: ['array', 'wrapper', 'wrapper2', 'paginated', 'keyed'], weights: [3, 2, 1, 2, 1] },
  { name: 'ref_name', values: ['none', 'kind', 'role', 'unnamed'], when: (d) => d.resources !== '1', requires: { resources: some('2', '3') } },
  { name: 'ref_carrier', values: ['member', 'object', 'link', 'file-link', 'text'], weights: [3, 1, 2, 1, 2], when: (d) => d.resources !== '1' && d.ref_name !== 'none', requires: { resources: some('2', '3'), ref_name: some('kind', 'role', 'unnamed') } },
  { name: 'self_ref', values: ['none', 'member', 'link', 'absolute-link', 'file-link', 'label'], weights: [4, 2, 1, 1, 2, 1] },
  { name: 'second_id', values: ['none', 'shared', 'installation', 'sparse'], weights: [5, 1, 1, 1] },
  { name: 'singleton', values: ['none', 'summary'], weights: [3, 1] },

  // What the answers hold besides.
  { name: 'time_form', values: ['none', 'rfc3339-s', 'rfc3339-ms', 'sql', 'rfc2822', 'epoch-s', 'epoch-ms', 'epoch-s-string', 'epoch-ms-string'], weights: [6, 2, 2, 1, 1, 1, 1, 1, 1] },
  { name: 'time_role', values: ['stored', 'at-reset', 'request', 'refreshed', 'expiry', 'period-start'], weights: [3, 2, 2, 2, 1, 1], when: (d) => d.time_form !== 'none', requires: { time_form: some('rfc3339-s', 'rfc3339-ms', 'epoch-s') } },
  { name: 'time_name', values: ['time-named', 'other'], weights: [2, 1], when: (d) => d.time_form !== 'none', requires: { time_form: some('rfc3339-s', 'rfc3339-ms', 'epoch-s') } },
  { name: 'secret', values: ['none', 'named-shared', 'named-installation', 'nested-object', 'echoed', 'innocent-only', 'credential-echo'], weights: [8, 1, 1, 1, 1, 1, 1], requires: (value) => (value === 'credential-echo' ? { auth: some('bearer', 'header-key', 'basic') } : {}) },
  { name: 'installation_value', values: ['none', 'path', 'memory'], weights: [6, 1, 1] },
  { name: 'random_member', values: ['none', 'few', 'two'], weights: [8, 1, 1] },

  // What can be written, and how a create answers.
  { name: 'writes', values: ['none', 'create', 'create-update', 'full'], weights: [3, 3, 2, 2] },
  { name: 'create_echo', values: ['row', 'wrapped', 'id-only', 'location', 'kind-named', 'link'], weights: [4, 2, 1, 1, 1, 1], when: (d) => d.writes !== 'none', requires: { writes: some('create', 'create-update', 'full') } },
];

/** [dimension, values, dimension, values]: the first being one of its values excludes the second being one of its. */
export const CONSTRAINTS = [
  ['relation', ['credentials'], 'auth', ['none']],
  ['fault_kind', ['shift_time'], 'time_form', ['none']],
  ['fault_target', ['time'], 'time_form', ['none']],
  ['fault_kind', ['swap_reference'], 'ref_name', ['none', '-']],
  ['fault_target', ['reference'], 'ref_name', ['none', '-']],
  ['fault_target', ['secret'], 'secret', ['none']],
  ['fault_op', ['create'], 'writes', ['none']],
  // A create that answers with the identifier alone, or with a link, has no member for a fault to be planted at.
  ['fault_op', ['create'], 'create_echo', ['id-only', 'location', 'kind-named', 'link']],
  ['fault_kind', ['array_truncate'], 'fault_op', ['item', 'create']],
  ['secret', ['credential-echo'], 'auth', ['none']],
  // A stand-in that answers 404 or 500 answers the reset so too: the run stops there and shows nothing of the stand-in.
  ['standin', ['same-404', 'same-500', 'both-404', 'both-500'], 'state', ['reset']],
];

/**
 * Places that are not a dimension either, and not by construction: what the servers saw of a
 * difference, said beside its group. Whether such a place is the engine's doing is for whoever
 * reads the result to find out.
 */
export const AS_SEEN = {
  'rows=apart': 'the two installations showed different rows at that address: the request names an identifier only one of them holds, or what they were asked before left them with different rows',
};

export const dimension = (name) => DIMENSIONS.find((d) => d.name === name);

/** Whether a full set of values meets a constraint, or leaves a dimension without a value it must have. */
export function invalid(dims) {
  for (const d of DIMENSIONS) {
    const applies = d.when ? d.when(dims) : true;
    if (applies && dims[d.name] === '-') return `${d.name} applies and has no value`;
    if (!applies && dims[d.name] !== '-') return `${d.name}=${dims[d.name]} does not apply`;
  }
  for (const [a, as, b, bs] of CONSTRAINTS) if (as.includes(dims[a]) && bs.includes(dims[b])) return `${a}=${dims[a]} with ${b}=${dims[b]}`;
  return null;
}

/**
 * Places where the two copies of a case hold different values although their code is the same:
 * each installation drew, computed or stamped its own. A difference reported there is a
 * difference in data, and whether an engine may call it a change is a question for whoever
 * reads the result; the result says so beside every group that names such a place.
 */
export const BY_CONSTRUCTION = {
  'identifiers=installation': 'each installation issued its own identifiers',
  'second_id=installation': 'each installation drew its own second identifier',
  'installation_value=path': 'a path each installation computes for itself',
  'installation_value=memory': 'a figure that differs with every answer',
  'secret=named-installation': 'each installation issued its own secret',
  'secret=nested-object': 'each installation issued its own secret',
  'secret=echoed': 'each installation issued its own secret',
  'secret=innocent-only': 'each installation issued its own value',
  'secret=credential-echo': 'each environment is configured with its own credential, and the answer repeats it',
  'random_member=few': 'drawn anew for every answer',
  'random_member=two': 'drawn anew for every answer',
  'time_role=request': 'the time of the request',
  'time_role=at-reset': 'stamped by each installation when its state was made',
  'time_role=refreshed': 'refreshed by each installation on its own schedule',
  'time_role=expiry': 'worked out from the time of the request',
  'time_role=period-start': 'the start of the current period',
  // Not a dimension: the place of a difference inside a row the run itself created (see `drawnAtCreation` in server.mjs).
  'row=created': 'what a run creates, each environment draws for itself: its identifier where the form is random (and so every reference to it), its second identifier, its secret, the moment it was stored',
};
