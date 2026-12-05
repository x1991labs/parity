// One cell of the decision table: a synthetic application (two identical copies), a source
// kind, a credential state, a refusal style. Used by the matrix and by the simulation.
import { serve, fresh, write, parity, report, facts } from './preflight.mjs';

export const GOOD = 'good-credential-0123456789abcdef';
export const BAD = 'bad-credential-fedcba9876543210';

export const SOURCES = ['oas-precise', 'oas-global', 'oas-none', 'imp-flagged-precise', 'imp-all-flagged', 'imp-unflagged', 'mixed'];
// The last two are working credentials with something else going on in the candidate.
export const CREDS = ['right', 'wrong-baseline', 'wrong-candidate', 'wrong-both', 'none', 'right/candidate-regressed', 'right/candidate-stand-in'];
export const BASE_APIS = ['all-protected', 'mostly-protected/public-short', 'mostly-protected/public-long', 'mostly-public/public-short', 'mostly-public/public-long', 'all-public'];
// Applications with operations a working credential does not open.
export const EXTRA_APIS = ['x-other-shortest', 'x-public-then-other', 'x-other-and-missing', 'x-scoped-token', 'x-missing-first', 'x-forbidden-first'];
export const APIS = [...BASE_APIS, ...EXTRA_APIS];
export const REFUSALS = ['401', '403', '404', '302', 'html200', 'json200'];
export const SCHEMES = ['bearer', 'basic', 'header', 'query', 'cookie'];

/**
 * The read operations of the application: [path, kind].
 *   public     answers anyone
 *   protected  answers the working credential; refuses everyone else in the application's style
 *   other      needs a credential the run does not have: 401 to the working credential too
 *   forbidden  the working credential is recognised but not allowed: 403
 *   missing    a read of one item with a made-up identifier: 404 to the working credential
 */
export function operations(api) {
  const short = ['/a1', '/a2', '/a3', '/a4', '/a5', '/a6'];
  const long = ['/resources-1', '/resources-2', '/resources-3', '/resources-4', '/resources-5', '/resources-6'];
  const [kind, placement] = api.split('/');
  if (kind in { 'all-protected': 1, 'mostly-protected': 1, 'mostly-public': 1, 'all-public': 1 }) {
    const publics = { 'all-protected': 0, 'mostly-protected': 2, 'mostly-public': 4, 'all-public': 6 }[kind];
    const ops = [];
    if (placement === 'public-long') {
      for (let i = 0; i < 6 - publics; i++) ops.push([short[i], 'protected']);
      for (let i = 0; i < publics; i++) ops.push([long[i], 'public']);
    } else {
      for (let i = 0; i < publics; i++) ops.push([short[i], 'public']);
      for (let i = 0; i < 6 - publics; i++) ops.push([long[i], 'protected']);
    }
    return ops;
  }
  const rest = (n) => long.slice(0, n).map((p) => [p, 'protected']);
  if (api === 'x-other-shortest') return [['/a1', 'other'], ...rest(4), ['/resources-9-public', 'public']];
  if (api === 'x-public-then-other') return [['/a1', 'public'], ['/a2', 'other'], ...rest(4)];
  if (api === 'x-other-and-missing') return [['/a1', 'other'], ['/a2', 'missing'], ['/a3', 'missing'], ...rest(3)];
  if (api === 'x-scoped-token') return [['/a1', 'other'], ['/a2', 'other'], ['/a3', 'other'], ...rest(3)];
  if (api === 'x-missing-first') return [['/a1', 'missing'], ['/a2', 'missing'], ['/a3', 'missing'], ...rest(3)];
  if (api === 'x-forbidden-first') return [['/a1', 'forbidden'], ['/a2', 'forbidden'], ['/a3', 'forbidden'], ...rest(3)];
  throw new Error(`unknown api ${api}`);
}

function presented(q, scheme) {
  if (scheme === 'bearer') return /^Bearer (.+)$/.exec(q.headers.authorization ?? '')?.[1] ?? null;
  if (scheme === 'basic') {
    const m = /^Basic (.+)$/.exec(q.headers.authorization ?? '');
    return m ? Buffer.from(m[1], 'base64').toString().split(':')[1] ?? null : null;
  }
  if (scheme === 'header') return q.headers['x-api-key'] ?? null;
  if (scheme === 'query') return q.query.api_key ?? null;
  if (scheme === 'cookie') return /session=([^;]+)/.exec(q.headers.cookie ?? '')?.[1] ?? null;
  return null;
}

/** What the application answers: a status and what kind of body. The simulation uses the same table. */
export function answer({ kind, refusal, credential, regressed = false, standIn = false, first = false }) {
  // credential: 'good' | 'bad' | 'none'
  if (standIn) return { status: 200, body: 'empty' };
  if (kind === undefined) return { status: 404, body: 'error' };
  if (kind === 'public') return { status: 200, body: 'data' };
  if (credential !== 'good') {
    if (refusal === '302') return { status: 302, body: 'redirect' };
    if (refusal === 'html200') return { status: 200, body: 'page' };
    if (refusal === 'json200') return { status: 200, body: 'error' };
    return { status: Number(refusal), body: 'error' };
  }
  if (kind === 'other') return { status: 401, body: 'error' };
  if (kind === 'forbidden') return { status: 403, body: 'error' };
  if (kind === 'missing') return { status: 404, body: 'error' };
  // The candidate's regression: its first protected operation answers 401 to signed-in callers.
  if (regressed && first) return { status: 401, body: 'error' };
  return { status: 200, body: 'data' };
}

function respond(a) {
  const headers = a.status === 401 ? { 'www-authenticate': 'Bearer' } : a.status === 302 ? { location: '/login' } : {};
  if (a.body === 'redirect') return { status: a.status, text: '', headers };
  if (a.body === 'page') return { status: a.status, text: '<!doctype html><title>Sign in</title><form action="/login" method="post"><input name="user"><input name="password" type="password"></form>' };
  if (a.body === 'empty') return { status: a.status, body: {} };
  if (a.body === 'error') return { status: a.status, body: { error: a.status === 404 ? 'not found' : a.status === 403 ? 'forbidden' : 'unauthorized' }, headers };
  return { status: a.status, body: { items: [{ id: 1, name: 'first', active: true }, { id: 2, name: 'second', active: false }] } };
}

export async function application(config) {
  const state = { config };
  const server = await serve((q) => {
    const { ops, refusal, scheme, regressed, standIn } = state.config;
    const kinds = new Map(ops);
    const sent = presented(q, scheme);
    const firstProtected = ops.find(([, kind]) => kind === 'protected')?.[0];
    if (q.path === '/login' && !standIn) return { status: 200, text: '<!doctype html><title>Sign in</title>' };
    return respond(answer({ kind: kinds.get(q.path), refusal, credential: sent === GOOD ? 'good' : sent === null ? 'none' : 'bad', regressed, standIn, first: q.path === firstProtected }));
  });
  server.configure = (next) => { state.config = next; server.seen.length = 0; };
  return server;
}

function authYaml(scheme, value) {
  if (!value) return '';
  if (scheme === 'bearer') return `    auth: { bearer: "${value}" }\n`;
  if (scheme === 'basic') return `    auth: { basic: { username: ada, password: "${value}" } }\n`;
  if (scheme === 'header') return `    auth: { header: { name: X-Api-Key, value: "${value}" } }\n`;
  if (scheme === 'query') return `    query: { api_key: "${value}" }\n`;
  if (scheme === 'cookie') return `    headers: { Cookie: "session=${value}" }\n`;
  return '';
}

function openapi(ops, mode) {
  // precise: protected operations declare security, public ones `security: []`.
  // global:  one `security` at the root and nothing per operation (public ones included).
  // none:    no security anywhere.
  let text = 'openapi: 3.0.3\ninfo: { title: t, version: "1" }\n';
  if (mode !== 'none') text += 'components: { securitySchemes: { token: { type: http, scheme: bearer } } }\nsecurity: [{ token: [] }]\n';
  text += 'paths:\n';
  for (const [p, kind] of ops) {
    text += `  ${p}:\n    get:\n${mode === 'precise' && kind === 'public' ? '      security: []\n' : ''}      responses:\n        '200':\n          description: ok\n          content: { application/json: { schema: { type: object } } }\n`;
  }
  return text;
}

function requests(ops, flag) {
  // flag: 'precise' (protected ones carry credentials: true), 'all', 'none'
  return `requests:\n${ops.map(([p, kind]) => `  - { name: "GET ${p}", method: GET, path: ${p}${flag === 'all' || (flag === 'precise' && kind !== 'public') ? ', credentials: true' : ''} }`).join('\n')}\n`;
}

/** What each source says about each operation, in scenario order: the evidence the check has. */
export function evidence(source, ops) {
  const of = (kind, mode) => (mode === 'oas-precise' ? (kind === 'public' ? 'none' : 'declared') : mode === 'oas-global' ? 'declared' : mode === 'oas-none' ? 'none' : mode === 'imp-flagged-precise' ? (kind === 'public' ? 'none' : 'flagged') : mode === 'imp-all-flagged' ? 'flagged' : 'none');
  if (source !== 'mixed') return ops.map(([path, kind]) => ({ path, kind, evidence: of(kind, source) }));
  const half = ops.filter((_, i) => i % 2 === 0).map(([path, kind]) => ({ path, kind, evidence: of(kind, 'oas-precise') }));
  const rest = ops.filter((_, i) => i % 2 === 1).map(([path, kind]) => ({ path, kind, evidence: of(kind, 'imp-flagged-precise') }));
  return [...half, ...rest];
}

/** Which credential each environment is sent. */
export function credentialOf(creds, side) {
  if (creds === 'none') return 'none';
  if (creds === 'wrong-both' || creds === `wrong-${side}`) return 'bad';
  return 'good';
}

/**
 * Runs one cell with the binary. Returns the facts of the run and what the servers saw.
 * opts: { source, creds, api, refusal, scheme, dir, extraConfig, preflight, servers }
 */
export async function runCell(opts) {
  const { source, creds, api, refusal = '401', scheme = 'bearer', dir, extraConfig = '', preflight = true, servers } = opts;
  const ops = operations(api);
  const configs = [{ ops, refusal, scheme }, { ops, refusal, scheme, regressed: creds === 'right/candidate-regressed', standIn: creds === 'right/candidate-stand-in' }];
  // `servers`: a pair kept by the caller and reconfigured here (the matrix reuses two).
  const a = servers ? servers[0] : await application(configs[0]);
  const b = servers ? servers[1] : await application(configs[1]);
  if (servers) {
    a.configure(configs[0]);
    b.configure(configs[1]);
  }
  const work = fresh(dir);
  const value = (side) => ({ good: GOOD, bad: BAD, none: null })[credentialOf(creds, side)];
  let sources = '';
  if (source.startsWith('oas-')) {
    write(work, 'openapi.yaml', openapi(ops, source.slice(4)));
    sources = '  - openapi: ./openapi.yaml\n';
  } else if (source.startsWith('imp-')) {
    write(work, 'calls.yaml', requests(ops, { 'imp-flagged-precise': 'precise', 'imp-all-flagged': 'all', 'imp-unflagged': 'none' }[source]));
    sources = '  - requests: ./calls.yaml\n';
  } else {
    // mixed: a description (precise) for every other operation, marked imports for the rest.
    write(work, 'openapi.yaml', openapi(ops.filter((_, i) => i % 2 === 0), 'precise'));
    write(work, 'calls.yaml', requests(ops.filter((_, i) => i % 2 === 1), 'precise'));
    sources = '  - openapi: ./openapi.yaml\n  - requests: ./calls.yaml\n';
  }
  write(
    work,
    'parity.yaml',
    `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n${authYaml(scheme, value('baseline'))}  candidate:\n    url: ${b.url}\n${authYaml(scheme, value('candidate'))}sources:\n${sources}${preflight || /preflight/.test(extraConfig) ? '' : 'execution: { preflight: false }\n'}${extraConfig}`,
  );
  const run = await parity(['compare', '--quiet'], work);
  const r = report(work);
  const out = { cell: { source, creds, api, refusal, scheme }, code: run.code, facts: facts(r), report: r, stdout: run.out, stderr: run.err, seen: { baseline: a.seen.slice(), candidate: b.seen.slice() }, work };
  if (!servers) {
    await a.close();
    await b.close();
  }
  return out;
}
