// Where the scenarios of a case come from: the project a user would have for each source.
//
// A description (served by the application, or a file), commands copied from a terminal, a
// recording of a session, a collection, a request file written by hand, a workflow written by
// hand. The recorded sources are made by really asking a private copy of the baseline what a
// session would ask, so they hold what a recording holds: the baseline's own identifiers as
// they were, the credentials the session carried, the statuses that came back.
//
// The files a person writes by hand are written here as JSON, which is YAML: the engine reads
// them like any other, and a stub engine in the harness's own tests can read them without a
// YAML parser.
import { addresses } from './generate.mjs';
import { openapiDocument } from './openapi.mjs';
import { Environment } from './server.mjs';

const ABSENT = { 'int-small': 999999, 'int-large': 4242424242, uuid: '00000000-0000-4000-8000-000000000000', email: 'nobody@example.test' };
const absentIdentifier = (resource) => ABSENT[resource.idForm] ?? 'missing-zzz9';

/** The variables a project reads its credentials from, per environment. */
export function credentialVariables(testCase) {
  const { configured, single } = testCase.credentials;
  const name = (env, what) => (single ? `PARITY_DIFF_${what}` : `PARITY_DIFF_${env.toUpperCase()}_${what}`);
  const values = {};
  const names = {};
  for (const env of ['baseline', 'candidate']) {
    names[env] = { token: name(env, 'TOKEN'), key: name(env, 'KEY'), password: name(env, 'PASSWORD'), cookie: name(env, 'COOKIE') };
    const kind = testCase.def.auth.kind;
    if (kind === 'bearer' || kind === 'two-part') values[names[env].token] = configured[env].token;
    if (kind === 'header-key' || kind === 'query-key' || kind === 'two-part') values[names[env].key] = configured[env].key;
    if (kind === 'basic') values[names[env].password] = configured[env].password;
    if (kind === 'cookie') values[names[env].cookie] = configured[env].cookie;
  }
  return { names, values };
}

/** What one environment's entry in the configuration needs for the credentials, as an object. */
function credentialSettings(testCase, env, names) {
  const auth = testCase.def.auth;
  const v = (name) => `\${${name}}`;
  switch (auth.kind) {
    case 'none': return {};
    case 'bearer': return { auth: { bearer: v(names[env].token) } };
    case 'header-key': return { auth: { header: { name: auth.names.header, value: v(names[env].key) } } };
    case 'query-key': return { query: { [auth.names.query]: v(names[env].key) } };
    case 'basic': return { auth: { basic: { username: testCase.credentials.configured[env].user, password: v(names[env].password) } } };
    case 'cookie': return { headers: { Cookie: `${auth.names.cookie}=${v(names[env].cookie)}` } };
    case 'two-part': return { headers: { [auth.names.header]: v(names[env].key) }, auth: { bearer: v(names[env].token) } };
    default: throw new Error(`no authentication kind ${auth.kind}`);
  }
}

/** The same as block YAML, indented under an environment, for a configuration `init` wrote. */
function yamlBlock(value, indent) {
  const pad = ' '.repeat(indent);
  return Object.entries(value).map(([key, inner]) => (inner !== null && typeof inner === 'object' ? `${pad}${key}:\n${yamlBlock(inner, indent + 2)}` : `${pad}${key}: ${JSON.stringify(inner)}\n`)).join('');
}

/** What a client that holds the credentials sends with every request. */
function carried(testCase, env) {
  const auth = testCase.def.auth;
  const c = testCase.credentials.configured[env];
  switch (auth.kind) {
    case 'none': return { headers: {}, query: '' };
    case 'bearer': return { headers: { Authorization: `Bearer ${c.token}` }, query: '' };
    case 'header-key': return { headers: { [auth.names.header]: c.key }, query: '' };
    case 'query-key': return { headers: {}, query: `${auth.names.query}=${c.key}` };
    case 'basic': return { headers: { Authorization: `Basic ${Buffer.from(`${c.user}:${c.password}`).toString('base64')}` }, query: '', basic: `${c.user}:${c.password}` };
    case 'cookie': return { headers: { Cookie: `${auth.names.cookie}=${c.cookie}` }, query: '' };
    case 'two-part': return { headers: { [auth.names.header]: c.key, Authorization: `Bearer ${c.token}` }, query: '' };
    default: throw new Error(`no authentication kind ${auth.kind}`);
  }
}

// ───────────────────────────── what a session asks ─────────────────────────────

/**
 * The requests of a session against the definition, in order. A step's address is made from a
 * context: the seeded identifiers, and the identifier the session's own create returned.
 */
export function plan(def) {
  const steps = [];
  const read = (name, path) => steps.push({ name, kind: 'read', method: 'GET', path });
  for (const resource of def.resources) {
    const { parent } = addresses(def, resource);
    if (!parent) {
      read(`list ${resource.name}`, () => `/${resource.name}`);
      read(`${resource.kind} one`, (c) => `/${resource.name}/${c.segment(c.ids[resource.name][0])}`);
      if (resource.index === 0 && resource.rows > 1) read(`${resource.kind} two`, (c) => `/${resource.name}/${c.segment(c.ids[resource.name][1])}`);
    } else {
      read(`${resource.name} of a ${parent.kind}`, (c) => `/${parent.name}/${c.segment(c.ids[parent.name][0])}/${resource.name}`);
      read(`${resource.kind} of a ${parent.kind}`, (c) => `/${parent.name}/${c.segment(c.ids[parent.name][0])}/${resource.name}/${c.segment(c.ids[resource.name][0])}`);
    }
  }
  if (def.summary) read('summary', () => '/summary');
  for (const template of def.auth.restricted) read(`administration ${template.split('/').pop()}`, () => template);
  const first = def.resources[0];
  steps.push({ name: `absent ${first.kind}`, kind: 'negative', method: 'GET', path: (c) => `/${first.name}/${c.segment(absentIdentifier(first))}` });

  const main = def.resources[def.resources.length - 1];
  if (main.create) {
    const base = (c) => (main.parent ? `/${main.parent}/${c.segment(c.ids[main.parent][0])}/${main.name}` : `/${main.name}`);
    const item = (c) => `${base(c)}/${c.segment(c.created)}`;
    const body = (c) => ({ name: 'Parity sample', count: 2, ...(main.idForm === 'email' ? { email: 'parity.sample@example.test' } : {}), ...(main.ref ? { [main.ref.input]: c.ids[main.ref.to][0] } : {}) });
    steps.push({ name: `create a ${main.kind}`, kind: 'write', method: 'POST', path: base, body, creates: main.name });
    steps.push({ name: `read the new ${main.kind}`, kind: 'read', method: 'GET', path: item, chained: true });
    if (main.update) {
      steps.push({ name: `replace the ${main.kind}`, kind: 'write', method: 'PUT', path: item, body: () => ({ name: 'Parity renamed', count: 5, active: false }), chained: true });
      steps.push({ name: `amend the ${main.kind}`, kind: 'write', method: 'PATCH', path: item, body: () => ({ count: 9 }), chained: true });
      steps.push({ name: `read the amended ${main.kind}`, kind: 'read', method: 'GET', path: item, chained: true });
    }
    if (main.action) steps.push({ name: `${main.action} the ${main.kind}`, kind: 'write', method: 'POST', path: (c) => `${item(c)}/${main.action}`, chained: true });
    if (main.remove) {
      steps.push({ name: `delete the ${main.kind}`, kind: 'write', method: 'DELETE', path: item, chained: true });
      steps.push({ name: `the deleted ${main.kind}`, kind: 'negative', method: 'GET', path: item, chained: true });
    }
  }
  return steps;
}

/** Where a create's answer holds the new identifier, as a JSONPath, or null when it is only in a link. */
function createdAt(resource) {
  return { row: `$.${resource.key}`, wrapped: `$.data.${resource.key}`, 'id-only': `$.${resource.key}`, 'kind-named': `$.${resource.kind}_id` }[resource.create.echo] ?? null;
}

function createdIn(resource, answer) {
  let json = null;
  try { json = JSON.parse(answer.text); } catch { /* an answer without a body */ }
  const last = (link) => (typeof link === 'string' ? decodeURIComponent(link.split('/').pop()) : null);
  switch (resource.create.echo) {
    case 'row': case 'id-only': return json?.[resource.key] ?? null;
    case 'wrapped': return json?.data?.[resource.key] ?? null;
    case 'kind-named': return json?.[`${resource.kind}_id`] ?? null;
    case 'location': return last(answer.headers.location);
    case 'link': return last(json?.href);
    default: return null;
  }
}

/**
 * The session as it went against a private copy of the baseline with working credentials:
 * every step with its concrete address, what was sent and what came back.
 */
export function record(testCase, origin) {
  const { def } = testCase;
  const recorder = new Environment({ ...testCase, relation: { kind: 'identical', fault: null, standin: null, wrong: [] }, credentials: { ...testCase.credentials, expected: testCase.credentials.configured } }, 'baseline');
  recorder.origin = origin;
  recorder.restore('recording');
  const sent = carried(testCase, 'baseline');
  const context = { ids: Object.fromEntries(def.resources.map((r) => [r.name, recorder.identifiers(r.name)])), created: null, segment: (value) => encodeURIComponent(String(value)) };
  const exchanges = [];
  for (const step of plan(def)) {
    if (step.chained && context.created === null) continue;
    const path = step.path(context);
    const body = step.body ? JSON.stringify(step.body(context)) : '';
    const headers = { host: new URL(origin).host, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...Object.fromEntries(Object.entries(sent.headers).map(([k, v]) => [k.toLowerCase(), v])) };
    const answer = recorder.handle({ method: step.method, target: sent.query ? `${path}?${sent.query}` : path, headers, body });
    if (step.creates) context.created = createdIn(def.resources.find((r) => r.name === step.creates), answer);
    exchanges.push({ ...step, address: path, sent: body, status: answer.status, answer });
  }
  return { exchanges, context, sent };
}

// ───────────────────────────── the files of each source ─────────────────────────────

const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

function curlFile(testCase, origin, session) {
  const lines = session.exchanges.map((x) => {
    const url = `${origin}${x.address}${session.sent.query ? `?${session.sent.query}` : ''}`;
    const parts = ['curl'];
    if (x.method !== 'GET') parts.push('-X', x.method);
    parts.push(quote(url), '-H', quote('Accept: application/json'));
    if (session.sent.basic) parts.push('-u', quote(session.sent.basic));
    else for (const [name, value] of Object.entries(session.sent.headers)) parts.push('-H', quote(`${name}: ${value}`));
    if (x.sent) parts.push('-H', quote('Content-Type: application/json'), '--data-raw', quote(x.sent));
    return parts.join(' ');
  });
  return `${lines.join('\n')}\n`;
}

function harFile(testCase, origin, session) {
  const started = Date.UTC(2026, 10, 20, 9, 0, 0);
  const pairs = (object) => Object.entries(object).map(([name, value]) => ({ name, value: String(value) }));
  const entries = session.exchanges.map((x, i) => {
    const url = `${origin}${x.address}${session.sent.query ? `?${session.sent.query}` : ''}`;
    const type = x.answer.headers['content-type'] ?? 'x-unknown';
    return {
      startedDateTime: new Date(started + i * 1500).toISOString(),
      time: 12,
      request: {
        method: x.method, url, httpVersion: 'HTTP/1.1',
        headers: pairs({ Host: new URL(origin).host, Accept: 'application/json', ...(x.sent ? { 'Content-Type': 'application/json' } : {}), ...session.sent.headers }),
        queryString: session.sent.query ? [{ name: session.sent.query.split('=')[0], value: session.sent.query.split('=')[1] }] : [],
        cookies: session.sent.headers.Cookie ? [{ name: session.sent.headers.Cookie.split('=')[0], value: session.sent.headers.Cookie.split('=')[1] }] : [],
        headersSize: -1, bodySize: x.sent.length,
        ...(x.sent ? { postData: { mimeType: 'application/json', text: x.sent } } : {}),
      },
      response: {
        status: x.status, statusText: '', httpVersion: 'HTTP/1.1', headers: pairs(x.answer.headers), cookies: [],
        content: { size: x.answer.text.length, mimeType: type, text: x.answer.text },
        redirectURL: x.answer.headers.location ?? '', headersSize: -1, bodySize: x.answer.text.length,
      },
      cache: {}, timings: { send: 1, wait: 10, receive: 1 },
    };
  });
  return JSON.stringify({ log: { version: '1.2', creator: { name: 'browser', version: '1' }, entries } }, null, 1);
}

function postmanFile(testCase, origin, session) {
  const at = new URL(origin);
  const item = session.exchanges.map((x) => ({
    name: x.name,
    request: {
      method: x.method,
      header: [{ key: 'Accept', value: 'application/json' }, ...(x.sent ? [{ key: 'Content-Type', value: 'application/json' }] : []), ...Object.entries(session.sent.headers).map(([key, value]) => ({ key, value }))],
      url: {
        raw: `${origin}${x.address}${session.sent.query ? `?${session.sent.query}` : ''}`,
        protocol: 'http', host: at.hostname.split('.'), port: at.port, path: x.address.split('/').filter(Boolean),
        ...(session.sent.query ? { query: [{ key: session.sent.query.split('=')[0], value: session.sent.query.split('=')[1] }] } : {}),
      },
      ...(x.sent ? { body: { mode: 'raw', raw: x.sent, options: { raw: { language: 'json' } } } } : {}),
    },
    response: [],
  }));
  return JSON.stringify({ info: { name: 'Session', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item }, null, 1);
}

const declared = (expect, x) => (expect === 'all' || (expect === 'negative' && x.kind === 'negative') ? { expect: { status: x.status } } : {});

function requestsFile(testCase, session, { writes }) {
  const requests = session.exchanges
    .filter((x) => !x.chained && (writes || x.kind !== 'write'))
    .map((x) => ({ name: x.name, ...(x.method === 'GET' ? {} : { method: x.method }), path: x.address, ...(x.sent ? { body: JSON.parse(x.sent) } : {}), ...declared(testCase.source.expect, x) }));
  return JSON.stringify({ requests }, null, 2);
}

function workflowFile(testCase, session) {
  const { def } = testCase;
  const main = def.resources[def.resources.length - 1];
  const template = { ids: session.context.ids, created: '{{created_id}}', segment: (value) => (value === '{{created_id}}' ? value : encodeURIComponent(String(value))) };
  const steps = [];
  if (main.create) {
    const at = createdAt(main);
    for (const x of session.exchanges.filter((e) => e.creates || e.chained)) {
      if (x.chained && !at) continue;
      const index = plan(def).findIndex((s) => s.name === x.name);
      const step = plan(def)[index];
      steps.push({
        id: x.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase(), name: x.name,
        request: { method: x.method, path: step.path(template), ...(step.body ? { body: step.body(template) } : {}) },
        ...(x.creates && at ? { extract: { created_id: at } } : {}),
        ...declared(testCase.source.expect, x),
      });
    }
    // An identifier that comes back only inside a link cannot be taken from the answer: read the list instead.
    if (!at) steps.push({ id: 'list-after', name: `list ${main.name} after`, request: { method: 'GET', path: plan(def).find((s) => s.creates).path(template) } });
    return JSON.stringify({ name: `${main.kind} lifecycle`, steps }, null, 2);
  }
  const first = def.resources[0];
  const firstAt = { array: `$[0].${first.key}`, wrapper: `$.data[0].${first.key}`, wrapper2: `$.${first.name}[0].${first.key}`, paginated: `$.items[0].${first.key}` }[first.envelope];
  if (firstAt) {
    steps.push({ id: 'list', name: `list ${first.name}`, request: { method: 'GET', path: `/${first.name}` }, extract: { first_id: firstAt }, ...declared(testCase.source.expect, { kind: 'read', status: 200 }) });
    steps.push({ id: 'first', name: `the first ${first.kind}`, request: { method: 'GET', path: `/${first.name}/{{first_id}}` }, ...declared(testCase.source.expect, { kind: 'read', status: 200 }) });
  } else {
    steps.push({ id: 'list', name: `list ${first.name}`, request: { method: 'GET', path: `/${first.name}` } });
    steps.push({ id: 'one', name: `${first.kind} one`, request: { method: 'GET', path: `/${first.name}/${encodeURIComponent(String(session.context.ids[first.name][0]))}` } });
  }
  return JSON.stringify({ name: `first ${first.kind} of the list`, steps }, null, 2);
}

/**
 * The project of a case for two environments at `urls`: the files to write, the commands to
 * run in order (`init`, `import`), the edits a person makes to the configuration afterwards,
 * the variables the credentials are read from, and which files are the user's own recordings
 * (they hold the recorded credentials by nature and are not searched for them).
 */
export function project(testCase, urls) {
  const { def, source, state } = testCase;
  const variables = credentialVariables(testCase);
  const session = record(testCase, urls.baseline);
  const files = {};
  const commands = [];
  const edits = [];
  const inputs = [];
  const environments = (extra) => ['--baseline', urls.baseline, '--candidate', urls.candidate, ...extra];
  const byHand = () => {
    if (def.auth.kind === 'none') return;
    edits.push((text) => {
      let out = text;
      for (const env of ['baseline', 'candidate']) {
        const line = new RegExp(`(^  ${env}:\\n    url: .*\\n)`, 'm');
        if (!line.test(out)) throw new Error(`the configuration has no url line for ${env} to put the credentials under`);
        out = out.replace(line, (found) => `${found}${yamlBlock(credentialSettings(testCase, env, variables.names), 4)}`);
      }
      return out;
    });
  };
  const resetByHand = () => { if (state === 'reset') edits.push((text) => `${text.replace(/\s*$/, '\n')}\nstate:\n  reset:\n    - request: POST /__reset\n`); };

  switch (source.kind) {
    case 'openapi-served': {
      const flags = testCase.credentials.single ? (def.auth.kind === 'bearer' ? ['--bearer-env', variables.names.baseline.token] : ['--header-env', `${def.auth.names.header}=${variables.names.baseline.key}`]) : [];
      commands.push(['init', ...environments(flags)]);
      if (!testCase.credentials.single) byHand();
      resetByHand();
      break;
    }
    case 'openapi-file':
      files['openapi.json'] = JSON.stringify(openapiDocument(def), null, 1);
      commands.push(['init', ...environments(['--openapi', 'openapi.json', '--no-discover'])]);
      byHand();
      resetByHand();
      break;
    case 'curl': case 'har': case 'postman': {
      const name = { curl: 'calls.sh', har: 'session.har', postman: 'collection.postman.json' }[source.kind];
      files[name] = { curl: curlFile, har: harFile, postman: postmanFile }[source.kind](testCase, urls.baseline, session);
      inputs.push(name);
      commands.push(['init', ...environments(['--no-discover'])], ['import', name]);
      byHand();
      resetByHand();
      break;
    }
    case 'requests': case 'workflow': {
      const config = {
        version: 1,
        environments: Object.fromEntries(['baseline', 'candidate'].map((env) => [env, { url: urls[env], ...credentialSettings(testCase, env, variables.names) }])),
        sources: [{ requests: './tests/parity/requests.yaml' }, ...(source.kind === 'workflow' ? [{ workflows: './tests/parity/flow.yaml' }] : [])],
        ...(state === 'reset' ? { state: { reset: [{ request: 'POST /__reset' }] } } : {}),
      };
      files['parity.yaml'] = JSON.stringify(config, null, 2);
      files['tests/parity/requests.yaml'] = requestsFile(testCase, session, { writes: source.kind === 'requests' });
      if (source.kind === 'workflow') files['tests/parity/flow.yaml'] = workflowFile(testCase, session);
      break;
    }
    default:
      throw new Error(`no source ${source.kind}`);
  }
  // What the source wrote literally: the addresses of the session. A description writes templates.
  const described = source.kind.startsWith('openapi');
  const written = described ? [] : session.exchanges.map((x) => `${x.method} ${x.address}`);
  const literals = described ? [] : [...Object.values(session.context.ids).flat(), session.context.created].filter((v) => v !== null && v !== undefined).map(String);
  return { files, commands, edits, inputs, env: variables.values, written, literals, session };
}
