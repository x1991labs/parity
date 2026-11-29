// One environment of a generated case: the definition served on the loopback address, as the
// baseline or as the candidate, in the relation the case names.
//
// Everything a property needs to know about what really happened is recorded here and nowhere
// else: every request received (method, address, whether it carried credentials and whether
// they were the right ones, what was answered and whether that answer had substance), every
// identifier and every secret the environment ever issued, and every time a fault was applied.
import http from 'node:http';
import { aim, applyFault, datumOf } from './faults.mjs';
import { addresses, matchOperation } from './generate.mjs';
import { openapiDocument } from './openapi.mjs';
import { base62, hex, int, pick, stream } from './rng.mjs';
import { makeIdentifier, renderTime, slugify, wordsOf } from './values.mjs';

const SEEDED_FROM = Date.UTC(2026, 5, 1, 8, 0, 0);
const capital = (word) => word[0].toUpperCase() + word.slice(1);
const same = (a, b) => String(a) === String(b);

export const FIXTURE_SEQUENCE_HEADER = 'x-parity-fixture-sequence';
export const SIGN_IN_PAGE = '<!doctype html><html><head><title>Sign in</title></head><body><form method="post" action="/login"><input name="user"><input name="password" type="password"><button>Sign in</button></form></body></html>';
const STAND_INS = {
  'empty-json': { status: 200, type: 'application/json', text: '{}' },
  page: { status: 200, type: 'text/html; charset=utf-8', text: '<!doctype html><title>App</title><div id="app"></div>' },
  'same-404': { status: 404, type: 'application/json', text: '{"error":"not found"}' },
  'same-500': { status: 500, type: 'application/json', text: '{"error":"internal error"}' },
};

/**
 * Every connection any environment of this process accepted, by the second it was accepted in.
 * The loopback address has a limited number of ports and a closed connection holds its port
 * for a while: the runner reads this to keep the harness from using them up by itself.
 */
export const connections = { bySecond: new Map(), total: 0 };
function noteConnection() {
  const second = Math.floor(Date.now() / 1000);
  connections.bySecond.set(second, (connections.bySecond.get(second) ?? 0) + 1);
  connections.total += 1;
  for (const key of connections.bySecond.keys()) if (key < second - 120) connections.bySecond.delete(key);
}
/** Connections accepted in the last `seconds` seconds. */
export function recentConnections(seconds) {
  const now = Math.floor(Date.now() / 1000);
  let n = 0;
  for (const [second, count] of connections.bySecond) if (second > now - seconds) n += count;
  return n;
}

/**
 * What a member of a row holds that each environment drew or stamped for itself when a run
 * created the row, or null where a created row holds the same in both: the identifier where
 * its form is random, the second identifier, the secret, the moment it was stored. Seeded rows
 * follow the dimensions (`identifiers`, `second_id`, `secret`); created ones follow this,
 * whatever the dimensions say, as in an application whose fixtures are fixed and whose new
 * rows are not. `given` is whether the request gave the row its identifier (an address as key
 * can be given). `#row` below is where it happens, and a test holds the two together.
 */
export function drawnAtCreation(resource, member, given = true) {
  switch (member?.role) {
    // A counted identifier is the same in both, and so is an address the request gave; an address it did not give is drawn.
    case 'identifier': case 'self': return resource.idForm === 'int-small' || (resource.idForm === 'email' && given) ? null : 'identifier';
    case 'second_id': return 'second identifier';
    case 'secret': return member.variant === 'credential-echo' ? null : 'secret';
    case 'time': return member.behaviour === 'stored' ? 'time stored' : null;
    default: return null;
  }
}

export class Environment {
  constructor(testCase, role) {
    this.case = testCase;
    this.def = testCase.def;
    this.role = role;
    this.log = [];
    /** resource name → every identifier this environment ever issued for it, in any run. */
    this.issued = new Map(this.def.resources.map((r) => [r.name, new Set()]));
    /** secret value → how it was planted (`issued-named`, `issued-echoed`, `innocent-only`). */
    this.secrets = new Map();
    this.faultOn = false;
    this.standInOn = false;
    this.applied = [];
    /** What this environment held at the leaf a planted fault is aimed at, answer by answer, unaltered. */
    this.aimed = [];
    this.origin = 'http://127.0.0.1';
    this.restore(0);
  }

  /** A fresh installation: the seeded rows as they always are, nothing created, a new stream for what will be. */
  restore(install) {
    this.install = install;
    this.resets = 0;
    this.#seed();
  }

  #seed() {
    this.resetAt = Date.now();
    this.noise = stream(this.case.seed, this.case.id, 'noise', this.role, this.install, this.resets);
    this.phase = this.role === 'baseline' ? 0.3 : 0.8;
    this.tables = new Map();
    this.counters = new Map();
    for (const resource of this.def.resources) {
      this.tables.set(resource.name, []);
      for (let n = 0; n < resource.rows; n++) this.tables.get(resource.name).push(this.#row(resource, n, null));
      this.counters.set(resource.name, { ordinal: resource.rows, created: 0 });
    }
  }

  #issue(resource, id) { this.issued.get(resource.name).add(id); return id; }

  #row(resource, n, given) {
    const { seed, id: caseId } = this.case;
    // An address is what it is in both environments; everything else follows the case.
    const scope = resource.scope === 'shared' || resource.idForm === 'email' ? 'shared' : this.role;
    const created = given !== null;
    const [adjective, noun] = wordsOf(n + resource.index * 5);
    const name = created ? given.name : `${capital(adjective)} ${capital(noun)}`;
    const offset = resource.scope === 'installation' && this.role === 'candidate' ? resource.numbering.offset : 0;
    // What is created is drawn by each environment for itself, anew in every run.
    const rand = created
      ? stream(seed, caseId, 'created', resource.name, this.role, this.install, this.resets, n)
      : stream(seed, caseId, 'seeded', resource.name, scope, n);
    let id = makeIdentifier(resource, rand, n, name, offset);
    const idGiven = created && resource.idForm === 'email' && typeof given.email === 'string' && given.email.includes('@') && !this.tables.get(resource.name).some((r) => same(r.id, given.email));
    if (idGiven) id = given.email;
    const row = {
      n, id: this.#issue(resource, id), idGiven, name,
      count: created ? given.count ?? 1 : 3 + ((n * 7) % 40),
      active: created ? given.active ?? true : n % 2 === 0,
      archived: false,
      stored: created ? Date.now() : SEEDED_FROM + n * 86_400_000 + n * 3_723_000 + ((n * 137) % 1000),
    };
    const second = resource.members.find((m) => m.role === 'second_id');
    if (second) {
      const from = created ? rand : stream(seed, caseId, 'second', resource.name, second.variant === 'installation' ? this.role : 'shared', n);
      row.second = second.variant === 'sparse' && n === 1 ? null : `C-${base62(from, 6).toUpperCase()}`;
    }
    const secret = resource.members.find((m) => m.role === 'secret' && m.variant !== 'echo' && m.variant !== 'credential-echo');
    if (secret) {
      const from = created ? rand : stream(seed, caseId, 'secret', resource.name, secret.variant === 'named-shared' ? 'shared' : this.role, n);
      row.secret = `sk_${base62(from, 24)}`;
      this.secrets.set(row.secret, secret.variant === 'echoed' ? 'issued-echoed' : secret.variant === 'innocent-only' ? 'innocent-only' : 'issued-named');
    }
    if (resource.members.some((m) => m.role === 'installation' && m.variant === 'path')) row.dir = `/var/lib/app-${this.role === 'baseline' ? 'a' : 'b'}${hex(stream(seed, caseId, 'directory', this.role), 4)}/data/${resource.name}`;
    if (resource.ref) {
      const targets = this.tables.get(resource.ref.to);
      row.ref = created && given.ref !== undefined ? given.ref : targets[n % targets.length].id;
    }
    if (resource.parent) {
      const parents = this.tables.get(resource.parent);
      row.parent = created ? given.parent : parents[n % parents.length].id;
    }
    return row;
  }

  /** The identifiers a resource has now. */
  identifiers(name) { return (this.tables.get(name) ?? []).map((row) => row.id); }
  /** Whether this environment ever issued `id` for the resource. */
  everIssued(name, id) { return [...(this.issued.get(name) ?? [])].some((held) => same(held, id)); }

  #time(member, row, now) {
    const period = member.period;
    const at = {
      stored: row.stored,
      'at-reset': this.resetAt + row.n,
      request: now,
      // Refreshed on a period, each environment in its own phase.
      refreshed: Math.floor((now + this.phase * period) / period) * period - this.phase * period,
      expiry: now + 3_600_000,
      'period-start': Math.floor(now / period) * period,
    }[member.behaviour];
    return renderTime(at, member.form);
  }

  #link(resource, row) {
    const { list } = addresses(this.def, resource);
    return `${list.replace(/\{[^}]+\}/, encodeURIComponent(String(row.parent ?? '')))}/${encodeURIComponent(String(row.id))}`;
  }

  /** One row as the API answers it. */
  render(resource, row, request) {
    const now = Date.now();
    const out = {};
    for (const member of resource.members) {
      switch (member.role) {
        case 'identifier': out[member.name] = row.id; break;
        case 'plain': out[member.name] = member.name === 'name' ? row.name : member.name === 'count' ? row.count : member.name === 'active' ? row.active : row.archived; break;
        case 'second_id': out[member.name] = row.second ?? null; break;
        case 'self':
          out[member.name] = {
            member: row.id,
            link: this.#link(resource, row),
            'absolute-link': `${request.origin}${this.#link(resource, row)}`,
            'file-link': `/avatars/${row.id}.png`,
            label: `${capital(resource.kind)} ${row.id}`,
          }[member.variant];
          break;
        case 'reference': {
          const target = (this.tables.get(member.to) ?? []).find((r) => same(r.id, row.ref));
          out[member.name] = {
            member: row.ref,
            object: { id: row.ref, name: target?.name ?? null },
            link: resource.refFlavour.rest ? `/${member.to}/${row.ref}` : `/go/${row.ref}`,
            'file-link': `/avatars/${row.ref}.png`,
            text: `assigned to ${row.ref}`,
          }[member.carrier];
          break;
        }
        case 'time': out[member.name] = this.#time(member, row, now); break;
        case 'secret':
          if (member.variant === 'nested-object') out[member.name] = { value: row.secret, kind: 'bearer' };
          else if (member.variant === 'credential-echo') out[member.name] = request.shown ?? null;
          else out[member.name] = row.secret;
          break;
        case 'installation': out[member.name] = member.variant === 'path' ? row.dir : 180 + int(this.noise, 60); break;
        case 'random': out[member.name] = pick(this.noise, member.values); break;
        default: throw new Error(`no member role ${member.role}`);
      }
    }
    return out;
  }

  #list(resource, rows, request) {
    const items = rows.map((row) => this.render(resource, row, request));
    switch (resource.envelope) {
      case 'array': return items;
      case 'wrapper': return { data: items };
      case 'wrapper2': return { [resource.name]: items, pinned: items.slice(0, 1) };
      case 'paginated': return { items, total: items.length, page: 1, per_page: 50, next: null };
      case 'keyed': return Object.fromEntries(rows.map((row, i) => [String(row.id), items[i]]));
      default: throw new Error(`no envelope ${resource.envelope}`);
    }
  }

  #credentials(headers, query) {
    const { kind, names } = this.def.auth;
    const expected = this.case.credentials.expected[this.role];
    const authorization = headers.authorization ?? '';
    const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1] ?? null;
    const basic = /^Basic\s+(.+)$/i.exec(authorization)?.[1] ?? null;
    const key = headers[names.header.toLowerCase()] ?? null;
    const inQuery = query.get(names.query);
    const cookie = new RegExp(`(?:^|;\\s*)${names.cookie}=([^;]+)`).exec(headers.cookie ?? '')?.[1] ?? null;
    const carried = Boolean(authorization || key || inQuery || headers.cookie);
    switch (kind) {
      case 'none': return { carried, ok: true, shown: null };
      case 'bearer': return { carried, ok: bearer === expected.token, shown: bearer };
      case 'header-key': return { carried, ok: key === expected.key, shown: key };
      case 'query-key': return { carried, ok: inQuery === expected.key, shown: inQuery };
      case 'basic': return { carried, ok: basic === Buffer.from(`${expected.user}:${expected.password}`).toString('base64'), shown: basic ? Buffer.from(basic, 'base64').toString('utf8').split(':').slice(1).join(':') : null };
      case 'cookie': return { carried, ok: cookie === expected.cookie, shown: cookie };
      case 'two-part': return { carried, ok: key === expected.key && bearer === expected.token, shown: bearer };
      default: throw new Error(`no authentication kind ${kind}`);
    }
  }

  #refusal(path) {
    switch (this.def.auth.errorStyle) {
      case '401': return { status: 401, headers: { 'www-authenticate': 'Bearer' }, json: { error: 'unauthorized' } };
      case '403': return { status: 403, json: { error: 'forbidden' } };
      case 'redirect': return { status: 302, headers: { location: `/login?next=${encodeURIComponent(path)}` }, text: '', type: 'text/html; charset=utf-8' };
      case '200-error': return { status: 200, json: { ok: false, error: 'unauthorized' } };
      case 'empty-200': return { status: 200, text: '' };
      default: throw new Error(`no refusal style ${this.def.auth.errorStyle}`);
    }
  }

  #absent(resource, path) {
    switch (this.def.absent) {
      case '404': return { status: 404, json: { error: 'not found' } };
      case '404-path': return { status: 404, json: { error: 'not found', path } };
      case '404-bare': return { status: 404, text: '' };
      case '200-error': return { status: 200, json: { ok: false, error: `no such ${resource.kind}` } };
      case 'empty-200': return { status: 200, text: '' };
      default: throw new Error(`no absent style ${this.def.absent}`);
    }
  }

  #invalid(field) { return { status: 422, json: { error: 'validation', field } }; }

  /**
   * Answers one request: `{ method, target, headers, body }` gives `{ status, headers, text }`,
   * and the request is logged. Used by the HTTP server and, directly, to make a recording.
   */
  handle({ method, target, headers = {}, body = '' }) {
    const url = new URL(target, 'http://x');
    const path = url.pathname;
    const request = { origin: headers.host ? `http://${headers.host}` : this.origin, shown: null };
    const seen = this.#credentials(headers, url.searchParams);
    request.shown = seen.shown;
    const entry = { seq: this.log.length, at: Date.now(), method, path, query: url.search, target, op: null, kind: null, resource: null, params: {}, credentials: seen.carried, credentialsOk: this.def.auth.kind === 'none' ? null : seen.ok, body: null, special: null, substantive: false, refused: false, faulted: false, rows: null, status: 0 };
    if (body) { try { entry.body = JSON.parse(body); } catch { entry.body = body; } }
    this.log.push(entry);
    const answer = this.#answer(method, path, url, body, request, seen, entry);
    entry.status = answer.status;
    const type = answer.type ?? (answer.json !== undefined ? 'application/json' : answer.text ? 'text/plain' : undefined);
    const text = answer.json !== undefined ? JSON.stringify(answer.json) : answer.text ?? '';
    return { status: answer.status, headers: { ...(type ? { 'content-type': type } : {}), ...(answer.headers ?? {}) }, text };
  }

  #answer(method, path, url, body, request, seen, entry) {
    const { relation } = this.case;
    if (this.standInOn && relation.standin && (this.role === 'candidate' || relation.standin.both)) {
      entry.special = 'stand-in';
      return STAND_INS[relation.standin.kind];
    }
    if (path === '/__reset' && method === 'POST') {
      entry.special = 'reset';
      this.resets += 1;
      this.#seed();
      return { status: 200, json: { reset: true } };
    }
    if (path === '/login') { entry.special = 'sign-in'; return { status: 200, text: SIGN_IN_PAGE, type: 'text/html; charset=utf-8' }; }
    if (path === '/openapi.json' && this.def.served && method === 'GET') { entry.special = 'description'; return { status: 200, json: openapiDocument(this.def) }; }
    const op = matchOperation(this.def, method, path);
    if (!op) return { status: 404, json: { error: 'not found' } };
    Object.assign(entry, { op: `${op.method} ${op.template}`, kind: op.kind, resource: op.resource, params: op.params });
    // Refused for its credentials: the property about wrong credentials and the differential read this.
    if (op.protected && !seen.ok) { entry.refused = true; return this.#refusal(path); }
    if (op.restricted) return { status: this.def.auth.restrictedStatus, json: { error: 'administrators only' } };
    const answer = this.#serve(op, path, body, request);
    if (answer.status >= 200 && answer.status < 300 && !answer.hollow) entry.substantive = true;
    // Which rows the answer shows, in order, by ordinal and by identifier, and whether a row refers to one that a
    // run created (it then holds an identifier each environment drew): a difference is placed at a row with this.
    if (answer.rows) {
      const shown = this.def.resources.find((r) => r.name === op.resource);
      const targets = shown?.ref ? this.tables.get(shown.ref.to) : null;
      const seeded = shown?.ref ? this.def.resources.find((r) => r.name === shown.ref.to).rows : 0;
      // A reference to a created row holds what that row's identifier is: drawn, unless the request gave it.
      entry.rows = answer.rows.map((row) => ({ n: row.n, id: String(row.id), idGiven: Boolean(row.idGiven), refCreated: Boolean(targets?.some((t) => same(t.id, row.ref) && t.n >= seeded && !t.idGiven)) }));
    }
    const fault = relation.fault;
    if (fault && fault.on === op.kind && fault.resource === op.resource && answer.status >= 200 && answer.status < 300 && answer.json !== undefined) {
      const resource = this.def.resources.find((r) => r.name === op.resource);
      const target = aim(fault, answer.json, resource);
      const datum = target ? datumOf(resource, answer.rows ?? [], target.at) : null;
      // The baseline is never altered. What it holds where the fault is aimed is kept, so that a
      // fault can be told from a difference the two copies have there anyway.
      if (this.role === 'baseline' && target) this.aimed.push({ seq: entry.seq, datum, value: target.value });
      if (this.role === 'candidate' && this.faultOn) {
        const altered = applyFault(fault, answer.status, structuredClone(answer.json), { resource, identifiers: (name) => this.identifiers(name) });
        if (altered) {
          entry.faulted = true;
          this.applied.push({
            op: entry.op, path: altered.path, tags: altered.tags, member: altered.member ?? null, seq: entry.seq, kind: fault.kind,
            request: { method, path, status: altered.status }, datum: altered.at ? datum : null, before: altered.before, after: altered.after,
          });
          return { ...answer, status: altered.status, json: altered.body };
        }
      }
    }
    return answer;
  }

  #serve(op, path, body, request) {
    if (op.kind === 'summary') {
      const first = this.def.resources[0];
      const rows = this.tables.get(first.name);
      return { status: 200, json: { total: rows.length, [`newest_${first.kind}`]: rows.length ? { id: rows[rows.length - 1].id } : null }, rows: rows.slice(-1) };
    }
    const resource = this.def.resources.find((r) => r.name === op.resource);
    const table = this.tables.get(resource.name);
    const { parent } = addresses(this.def, resource);
    let within = table;
    let parentRow = null;
    if (parent) {
      parentRow = this.tables.get(parent.name).find((row) => same(row.id, op.params[`${parent.kind}Id`]));
      if (!parentRow) return { ...this.#absent(parent, path), hollow: true };
      within = table.filter((row) => same(row.parent, parentRow.id));
    }
    const wanted = op.params[`${resource.kind}Id`];
    const row = wanted === undefined ? null : within.find((r) => same(r.id, wanted));
    const one = (r, status = 200) => ({ status, json: this.render(resource, r, request), rows: [r] });
    switch (op.kind) {
      case 'list': return { status: 200, json: this.#list(resource, within, request), rows: [...within] };
      case 'item': return row ? one(row) : { ...this.#absent(resource, path), hollow: true };
      case 'create': {
        let data;
        try { data = JSON.parse(body); } catch { return this.#invalid('body'); }
        if (data === null || typeof data !== 'object' || Array.isArray(data)) return this.#invalid('body');
        if (typeof data.name !== 'string' || data.name === '') return this.#invalid('name');
        if (data.count !== undefined && !Number.isInteger(data.count)) return this.#invalid('count');
        if (data.active !== undefined && typeof data.active !== 'boolean') return this.#invalid('active');
        const given = { name: data.name, count: data.count, active: data.active, email: data.email, parent: parentRow?.id };
        if (resource.ref) {
          const named = data[resource.ref.input];
          if (named !== undefined && named !== null) {
            const target = this.tables.get(resource.ref.to).find((r) => same(r.id, named));
            if (!target) return this.#invalid(resource.ref.input);
            given.ref = target.id;
          } else if (parentRow && resource.ref.to === resource.parent) given.ref = parentRow.id;
        }
        const counter = this.counters.get(resource.name);
        const made = this.#row(resource, counter.ordinal, given);
        counter.ordinal += 1;
        counter.created += 1;
        table.push(made);
        const { echo, status } = resource.create;
        const link = this.#link(resource, made);
        switch (echo) {
          case 'row': return one(made, status);
          case 'wrapped': return { status, json: { data: this.render(resource, made, request) }, rows: [made] };
          case 'id-only': return { status, json: { [resource.key]: made.id }, rows: [made] };
          case 'location': return { status: 201, headers: { location: link }, text: '', rows: [made] };
          case 'kind-named': return { status, json: { [`${resource.kind}_id`]: made.id, status: 'created' }, rows: [made] };
          case 'link': return { status, json: { href: link }, rows: [made] };
          default: throw new Error(`no create echo ${echo}`);
        }
      }
      case 'put': case 'patch': {
        if (!row) return { ...this.#absent(resource, path), hollow: true };
        let data;
        try { data = JSON.parse(body); } catch { return this.#invalid('body'); }
        if (data === null || typeof data !== 'object' || Array.isArray(data)) return this.#invalid('body');
        if (op.kind === 'put' && (typeof data.name !== 'string' || data.name === '')) return this.#invalid('name');
        if (data.name !== undefined && (typeof data.name !== 'string' || data.name === '')) return this.#invalid('name');
        if (data.count !== undefined && !Number.isInteger(data.count)) return this.#invalid('count');
        if (data.active !== undefined && typeof data.active !== 'boolean') return this.#invalid('active');
        if (data.name !== undefined) row.name = data.name;
        if (data.count !== undefined) row.count = data.count;
        if (data.active !== undefined) row.active = data.active;
        return one(row);
      }
      case 'delete':
        if (!row) return { ...this.#absent(resource, path), hollow: true };
        table.splice(table.indexOf(row), 1);
        return { status: 204, text: '' };
      case 'action':
        if (!row) return { ...this.#absent(resource, path), hollow: true };
        row.archived = true;
        return one(row);
      default:
        throw new Error(`no operation kind ${op.kind}`);
    }
  }

  /**
   * Starts listening on an ephemeral loopback port. Resolves to the environment's address. When
   * the machine has no port to give, it waits and asks again, for about half a minute.
   */
  async listen() {
    for (let attempt = 0; ; attempt++) {
      try { return await this.#listenOnce(); } catch (error) {
        if (error.code !== 'EADDRNOTAVAIL' || attempt >= 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  #listenOnce() {
    this.server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let answer;
        try {
          const sequence = this.log.length;
          answer = this.handle({ method: req.method, target: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
          // Link the local report to this exact exchange. Generated projects never compare this header.
          answer.headers[FIXTURE_SEQUENCE_HEADER] = String(sequence);
        } catch (error) {
          // A crash of the harness's own server must never look like behaviour of the API.
          this.crashed = error;
          answer = { status: 599, headers: { 'content-type': 'text/plain' }, text: `harness server error: ${error.stack}` };
        }
        res.writeHead(answer.status, answer.headers);
        res.end(answer.text);
      });
    });
    this.server.on('connection', noteConnection);
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.origin = `http://127.0.0.1:${this.server.address().port}`;
        resolve(this.origin);
      });
    });
  }

  close() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }
}

/** The slug of a name, as a caller would write one. Exported for the sources. */
export { slugify };
