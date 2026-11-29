/**
 * DNS TXT verification stays in the control plane, on three conditions the
 * owner set (29 November 2026): "it uses the fixed trusted resolver,
 * validates query inputs and never connects to addresses returned by DNS."
 *
 * Each condition is tested here against the real adapter and the real
 * verification routes, with `fetch` and socket connections recorded. Nothing
 * in this file reaches a network: the resolver is a stub, and every other
 * destination fails as a network error would, after being recorded.
 */
import net from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createDohResolver, queryName, resolverEndpoint, type DnsResolver } from '../src/server/adapters/dns/index.ts';
import { runCron } from '../src/server/cron.ts';
import { query } from '../src/server/db.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';
import { actor, call, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import { challenge, check, destinationsPath, enableManaged, newKeys } from './managed-helpers.ts';

const KEYS = newKeys();
const RESOLVER = 'https://resolver.parity-test.example/dns-query';

beforeEach(async () => {
  await resetDb();
  enableManaged(KEYS);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(shutdown);

interface Asked {
  url: URL;
  redirect: RequestRedirect | undefined;
}

/** A resolver over a recording stub. `answer` gets the two parameters and returns the JSON body (or a Response). */
function stubResolver(answer: (name: string, type: string) => unknown, endpoint = RESOLVER): { resolver: DnsResolver; asked: Asked[] } {
  const asked: Asked[] = [];
  const resolver = createDohResolver(endpoint, (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    asked.push({ url, redirect: init.redirect });
    const body = answer(url.searchParams.get('name') ?? '', url.searchParams.get('type') ?? '');
    return body instanceof Response ? body : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/dns-json' } });
  }) as unknown as typeof fetch);
  return { resolver, asked };
}

/** Names that must never be put into a query. */
const HOSTILE_NAMES: [string, string][] = [
  // An attempt to add or replace a parameter, or to leave the query string.
  ['api.acme-shop.com&name=evil.example.org', 'a second name parameter'],
  ['api.acme-shop.com&type=ANY', 'a type parameter'],
  ['api.acme-shop.com?name=evil.example.org', 'a query'],
  ['api.acme-shop.com#fragment', 'a fragment'],
  ['api.acme-shop.com/../../admin', 'a path'],
  ['api.acme-shop.com/dns-query', 'a path'],
  ['evil.example.org/dns-query?name=api.acme-shop.com', 'another resolver path'],
  ['@evil.example.org', 'userinfo'],
  ['user:pass@api.acme-shop.com', 'userinfo'],
  ['api.acme-shop.com:53', 'a port'],
  ['api.acme-shop.com%26name%3Devil.example.org', 'percent-encoding'],
  ['%61pi.acme-shop.com', 'percent-encoding'],
  ['api.acme-shop.com\r\nHost: evil.example.org', 'a header injection'],
  ['api.acme-shop.com\nx', 'a line break'],
  ['api.acme-shop.com\u0000', 'a NUL'],
  ['api.acme-shop.com\t', 'a tab'],
  [' api.acme-shop.com', 'leading whitespace'],
  ['api.acme-shop.com ', 'trailing whitespace'],
  ['api acme-shop.com', 'a space'],
  ['https://api.acme-shop.com', 'a URL'],
  ['//api.acme-shop.com', 'a scheme-relative URL'],
  ['api.acme-shop.com\\evil', 'a backslash'],
  // Addresses, in every spelling.
  ['93.184.216.34', 'an IPv4 address'],
  ['127.0.0.1', 'loopback'],
  ['169.254.169.254', 'the metadata address'],
  ['2130706433', 'a decimal address'],
  ['0x7f000001', 'a hexadecimal address'],
  ['0x7f.0.0.1', 'hexadecimal parts'],
  ['127.1', 'a shortened address'],
  ['10.0.0.1.', 'an address with a root dot'],
  ['api.acme-shop.0x1f', 'a hexadecimal last label'],
  ['api.acme-shop.123', 'a numeric last label'],
  ['::1', 'an IPv6 address'],
  ['[::1]', 'a bracketed IPv6 address'],
  ['2606:4700:4700::1111', 'an IPv6 address'],
  ['::ffff:127.0.0.1', 'a mapped address'],
  // Not a host name.
  ['', 'empty'],
  ['.', 'the root'],
  ['..', 'two dots'],
  ['localhost', 'a single label'],
  ['com', 'a single label'],
  ['api..acme-shop.com', 'an empty label'],
  ['.api.acme-shop.com', 'a leading dot'],
  ['api.acme-shop.com..', 'two root dots'],
  ['*.acme-shop.com', 'a wildcard'],
  ['api.acme-shop.com,evil.example.org', 'two names'],
  [`${'a'.repeat(64)}.acme-shop.com`, 'a label of 64 characters'],
  [`${Array.from({ length: 51 }, () => 'abcd').join('.')}.com`, 'a name of 258 characters'],
  // Internationalised names are accepted in their xn-- form only; raw Unicode is refused, not converted here.
  ['münchen.example.de', 'a U-label'],
  ['аpi.acme-shop.com', 'a Cyrillic look-alike of "api"'],
  ['api.acme-shop.com。evil.example.org', 'an ideographic full stop'],
  ['api​.acme-shop.com', 'a zero-width space'],
  ['ａpi.acme-shop.com', 'a full-width letter'],
  ['api.acme‐shop.com', 'a Unicode hyphen'],
];

describe('query inputs are validated before anything is sent', () => {
  test('a name is a lower-case ASCII host name of at least two labels, or it is not asked about', () => {
    for (const [name, what] of HOSTILE_NAMES) expect(queryName(name), `${what}: ${JSON.stringify(name)}`).toBeNull();
    for (const notText of [null, undefined, 42, {}, ['api.acme-shop.com']]) expect(queryName(notText)).toBeNull();

    expect(queryName('api.acme-shop.com')).toBe('api.acme-shop.com');
    expect(queryName('_parity-challenge.api.acme-shop.com')).toBe('_parity-challenge.api.acme-shop.com');
    // Normalised: case folded, the root dot dropped. Nothing else is changed.
    expect(queryName('API.Acme-Shop.COM.')).toBe('api.acme-shop.com');
    // An internationalised name in the form the origin parser stores it.
    expect(queryName('xn--mnchen-3ya.example.de')).toBe('xn--mnchen-3ya.example.de');
    expect(queryName('_parity-challenge.xn--mnchen-3ya.example.de')).toBe('_parity-challenge.xn--mnchen-3ya.example.de');
    // The limits themselves: 63 per label, 253 in all.
    expect(queryName(`${'a'.repeat(63)}.acme-shop.com`)).not.toBeNull();
    const longest = `${Array.from({ length: 49 }, () => 'abcd').join('.')}.abcdefgh`;
    expect(longest.length).toBe(253);
    expect(queryName(longest)).toBe(longest);
    expect(queryName(`${longest}h`)).toBeNull();
    // A name that only looks numeric at the end is a name; an all-numeric last label is not.
    expect(queryName('api.acme-shop.co1')).toBe('api.acme-shop.co1');
    expect(queryName('192.168.1.1.nip.io')).toBe('192.168.1.1.nip.io');
  });

  test('no hostile name reaches the resolver, as a TXT or as an address question: no request is made at all', async () => {
    const { resolver, asked } = stubResolver(() => ({ Status: 0, Answer: [{ type: 16, data: '"parity-challenge=x"' }, { type: 1, data: '93.184.216.34' }] }));
    for (const [name, what] of HOSTILE_NAMES) {
      expect(await resolver.txt(name), what).toMatchObject({ status: 'unavailable' });
      expect(await resolver.addresses(name), what).toMatchObject({ status: 'unavailable' });
    }
    expect(asked).toEqual([]);
  });

  test('a valid name is sent as exactly two parameters of the resolver\'s URL, and nothing else about the request can be chosen by it', async () => {
    const { resolver, asked } = stubResolver(() => ({ Status: 3 }));
    await resolver.txt('_parity-challenge.API.acme-shop.com.');
    await resolver.addresses('xn--mnchen-3ya.example.de');
    expect(asked.map((a) => a.url.toString())).toEqual([
      `${RESOLVER}?name=_parity-challenge.api.acme-shop.com&type=TXT`,
      `${RESOLVER}?name=xn--mnchen-3ya.example.de&type=A`,
      `${RESOLVER}?name=xn--mnchen-3ya.example.de&type=AAAA`,
    ]);
    for (const { url, redirect } of asked) {
      expect(url.origin + url.pathname).toBe(RESOLVER);
      expect([...url.searchParams.keys()]).toEqual(['name', 'type']);
      expect(url.username + url.password + url.hash).toBe('');
      // A resolver that answers with a redirect is not followed anywhere.
      expect(redirect).toBe('error');
    }
  });
});

describe('the resolver is fixed: the operator\'s setting, and only an https URL with nothing attached', () => {
  test('the endpoint is https, without credentials, query or fragment, or it is not used', () => {
    expect(resolverEndpoint('https://cloudflare-dns.com/dns-query')?.toString()).toBe('https://cloudflare-dns.com/dns-query');
    expect(resolverEndpoint('https://dns.google/resolve')?.toString()).toBe('https://dns.google/resolve');
    for (const bad of [
      'http://cloudflare-dns.com/dns-query',
      'https://user:secret@cloudflare-dns.com/dns-query',
      'https://user@cloudflare-dns.com/dns-query',
      'https://cloudflare-dns.com/dns-query?name=fixed.example.org',
      'https://cloudflare-dns.com/dns-query?',
      'https://cloudflare-dns.com/dns-query#x',
      'ftp://cloudflare-dns.com/dns-query',
      'file:///etc/resolv.conf',
      '//cloudflare-dns.com/dns-query',
      'cloudflare-dns.com/dns-query',
      '',
      'not a url',
    ]) {
      expect(resolverEndpoint(bad), bad).toBeNull();
    }
  });

  test('with a resolver setting that is not acceptable, nothing is asked and nothing verifies', async () => {
    for (const endpoint of ['http://resolver.parity-test.example/dns-query', 'https://u:p@resolver.parity-test.example/dns-query', 'https://resolver.parity-test.example/dns-query?name=x.example.org']) {
      const { resolver, asked } = stubResolver(() => ({ Status: 0, Answer: [{ type: 16, data: '"anything"' }] }), endpoint);
      expect(await resolver.txt('_parity-challenge.api.acme-shop.com'), endpoint).toMatchObject({ status: 'unavailable' });
      expect(await resolver.addresses('api.acme-shop.com'), endpoint).toMatchObject({ status: 'unavailable' });
      expect(asked, endpoint).toEqual([]);
    }
  });

  test('nothing a workspace sends can choose the resolver: the only source is PARITY_MANAGED_DOH_URL', async () => {
    process.env.PARITY_MANAGED_DNS = 'doh';
    process.env.PARITY_MANAGED_DOH_URL = RESOLVER;
    const recorder = record(() => ({ Status: 3 }));
    const admin = await proAdmin();
    // Fields a caller might hope are read: none of them is.
    const extra = { resolver: 'https://evil.example.org/dns-query', doh_url: 'https://evil.example.org/dns-query', dns: 'https://evil.example.org', nameserver: '203.0.113.9' };
    const created = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: 'https://api.customer-co.com', method: 'dns', ...extra } });
    expect(created.status).toBe(201);
    await call('POST', `${destinationsPath(admin)}/${created.body.destination.id}/check?resolver=https://evil.example.org/dns-query`, {
      cookie: admin.cookie,
      body: extra,
      headers: { 'x-resolver': 'https://evil.example.org/dns-query', 'x-forwarded-host': 'evil.example.org' },
    });
    expect(recorder.fetches.length).toBeGreaterThan(0);
    for (const url of recorder.fetches) expect(url.origin + url.pathname).toBe(RESOLVER);
    expect(recorder.sockets).toEqual([]);
  });
});

// ---- the whole verification path, with every outbound request recorded -------------------------------------

interface Recorder {
  fetches: URL[];
  sockets: string[];
}

function record(answers: (name: string, type: string) => unknown): Recorder {
  const recorder: Recorder = { fetches: [], sockets: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    recorder.fetches.push(url);
    if (url.origin + url.pathname !== RESOLVER) throw new TypeError('fetch failed');
    const body = answers(url.searchParams.get('name') ?? '', url.searchParams.get('type') ?? '');
    return body instanceof Response ? body : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/dns-json' } });
  });
  const database = process.env.PARITY_TEST_DATABASE_URL ? new URL(process.env.PARITY_TEST_DATABASE_URL) : null;
  const connect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...original: unknown[]) {
    let args = original;
    if (Array.isArray(args[0])) args = args[0] as unknown[];
    const first = args[0] as { host?: string; port?: number; path?: string } | number | string;
    const where = typeof first === 'object' && first !== null ? `${first.host ?? first.path ?? 'localhost'}:${first.port ?? ''}` : `${typeof args[1] === 'string' ? args[1] : 'localhost'}:${String(first)}`;
    if (!database || where !== `${database.hostname}:${database.port}`) recorder.sockets.push(where);
    return (connect as (...a: unknown[]) => net.Socket).apply(this, original);
  });
  return recorder;
}

async function proAdmin(): Promise<Actor> {
  const admin = await actor();
  await setPlan(admin.orgId, 'pro');
  return admin;
}

/** Everything an answer could name that somebody might be tempted to connect to. */
const CANARIES = ['canary-cname.attacker.example.org', 'canary-ns.attacker.example.org', 'canary-mx.attacker.example.org', 'canary-txt.attacker.example.org', '203.0.113.77', '10.0.0.5', '169.254.169.254', '127.0.0.1', '::1', 'fd00:ec2::254', '2001:db8::77'];

describe('nothing an answer names is ever connected to', () => {
  test('a verification by DNS asks the resolver two questions about the verified origin and contacts nothing else, whatever the answers hold', async () => {
    process.env.PARITY_MANAGED_DNS = 'doh';
    process.env.PARITY_MANAGED_DOH_URL = RESOLVER;
    const admin = await proAdmin();
    const d = await challenge(admin, 'https://api.customer-co.com:8443', 'dns');
    // The customer's zone answers with everything it can: a CNAME chain, URLs in TXT records, addresses
    // of every kind, and records for other names and of other types.
    const recorder = record((name, type) => {
      const cname = { name, type: 5, data: 'canary-cname.attacker.example.org.' };
      const noise = [
        { name, type: 2, data: 'canary-ns.attacker.example.org.' },
        { name, type: 15, data: '10 canary-mx.attacker.example.org.' },
      ];
      // Outside the answer section: glue for the CNAME's target, at an address nobody should dial.
      const glue = [{ name: 'canary-cname.attacker.example.org.', type: 1, data: '203.0.113.77' }];
      if (type === 'TXT') {
        return {
          Status: 0,
          Answer: [cname, ...noise, { name, type: 16, data: '"https://canary-txt.attacker.example.org/fetch-me"' }, { name, type: 16, data: '"v=spf1 ip4:10.0.0.5 include:canary-txt.attacker.example.org -all"' }, { name, type: 16, data: `"${d.challenge.dns.value}"` }],
        };
      }
      if (type === 'A') return { Status: 0, Answer: [cname, ...noise, { name, type: 1, data: '93.184.216.34' }], Authority: glue, Additional: glue };
      return { Status: 0, Answer: [cname, { name, type: 28, data: '2606:2800:220:1::1' }], Additional: [{ name: 'canary-ns.attacker.example.org.', type: 28, data: '2001:db8::77' }], Comment: 'see https://canary-txt.attacker.example.org' };
    });
    const res = await check(admin, d.id);
    expect(res.body.destination.status).toBe('verified');

    // Exactly the two questions, about names derived from the verified origin: the challenge record, then the host.
    expect(recorder.fetches.map((url) => `${url.searchParams.get('type')} ${url.searchParams.get('name')}`)).toEqual(['TXT _parity-challenge.api.customer-co.com', 'A api.customer-co.com', 'AAAA api.customer-co.com']);
    for (const url of recorder.fetches) {
      expect(url.origin + url.pathname).toBe(RESOLVER);
      expect([...url.searchParams.keys()]).toEqual(['name', 'type']);
    }
    expect(recorder.sockets).toEqual([]);
    const contacted = JSON.stringify([recorder.fetches.map(String), recorder.sockets]);
    for (const canary of CANARIES) expect(contacted, canary).not.toContain(canary);
    expect(contacted).not.toContain('customer-co.com:8443');
  });

  test('addresses in an answer are read as text and judged, never dialled: private, loopback, metadata, IPv6, and things that are not addresses', async () => {
    process.env.PARITY_MANAGED_DNS = 'doh';
    process.env.PARITY_MANAGED_DOH_URL = RESOLVER;
    const admin = await proAdmin();
    const answers: Record<string, { type: number; data: string }[]> = {};
    let txt = '';
    const recorder = record((name, type) => {
      if (type === 'TXT') return { Status: 0, Answer: [{ type: 16, data: `"${txt}"` }] };
      const records = (answers[type] ?? []).map((r) => ({ name, ...r }));
      return records.length > 0 ? { Status: 0, Answer: records } : { Status: 0 };
    });
    const cases: [string, Record<string, { type: number; data: string }[]>, string][] = [
      ['private', { A: [{ type: 1, data: '10.0.0.5' }] }, 'pending'],
      ['loopback', { A: [{ type: 1, data: '127.0.0.1' }] }, 'pending'],
      ['metadata', { A: [{ type: 1, data: '169.254.169.254' }] }, 'pending'],
      ['ipv6-loopback', { AAAA: [{ type: 28, data: '::1' }] }, 'pending'],
      ['ipv6-ula', { AAAA: [{ type: 28, data: 'fd00:ec2::254' }] }, 'pending'],
      ['mixed', { A: [{ type: 1, data: '93.184.216.34' }], AAAA: [{ type: 28, data: '::ffff:10.0.0.5' }] }, 'pending'],
      ['a-url', { A: [{ type: 1, data: 'https://canary-txt.attacker.example.org/' }] }, 'pending'],
      ['a-name', { A: [{ type: 1, data: 'canary-cname.attacker.example.org' }] }, 'pending'],
      ['a-port', { A: [{ type: 1, data: '93.184.216.34:22' }] }, 'pending'],
      ['public', { A: [{ type: 1, data: '93.184.216.34' }] }, 'verified'],
    ];
    for (const [label, records, expected] of cases) {
      const d = await challenge(admin, `https://${label}.customer-co.com`, 'dns');
      txt = d.challenge.dns.value;
      for (const key of Object.keys(answers)) delete answers[key];
      Object.assign(answers, records);
      const res = await check(admin, d.id);
      expect(res.body.destination.status, label).toBe(expected);
    }
    expect(recorder.fetches.length).toBe(cases.length * 3);
    for (const url of recorder.fetches) expect(url.origin + url.pathname).toBe(RESOLVER);
    expect(recorder.sockets).toEqual([]);
    const contacted = JSON.stringify(recorder.fetches.map(String));
    for (const canary of CANARIES) expect(contacted, canary).not.toContain(canary);
  });

  test('a resolver that redirects, fails or answers nonsense proves nothing, and its redirect is not followed', async () => {
    process.env.PARITY_MANAGED_DNS = 'doh';
    process.env.PARITY_MANAGED_DOH_URL = RESOLVER;
    const admin = await proAdmin();
    const d = await challenge(admin, 'https://api.customer-co.com', 'dns');
    const responses: (() => Response)[] = [
      // What `redirect: 'error'` turns a redirect into is a thrown network error; this is the platform doing so.
      () => {
        throw new TypeError('fetch failed: redirect mode is set to error');
      },
      () => new Response('upstream down', { status: 502 }),
      () => new Response('<html>captive portal</html>', { status: 200 }),
      () => new Response(JSON.stringify({ Status: 2 })),
      () => new Response(JSON.stringify({ Status: 0, Answer: 'not a list' })),
      () => new Response('x'.repeat(70_000)),
    ];
    let index = 0;
    const recorder = record(() => responses[index]!());
    for (index = 0; index < responses.length; index++) {
      // A new hour's allowance each time: this is about the answers, not the rate limit.
      await query('DELETE FROM parity.managed_check_counters');
      const res = await check(admin, d.id);
      expect(res.body.destination.status, String(index)).toBe('pending');
      expect(res.body.check.outcome === 'unavailable' || res.body.check.outcome === 'mismatch', String(index)).toBe(true);
    }
    for (const url of recorder.fetches) expect(url.origin + url.pathname).toBe(RESOLVER);
    expect(recorder.sockets).toEqual([]);
  });

  test('the periodic re-check asks the same two questions and contacts nothing else', async () => {
    process.env.PARITY_MANAGED_DNS = 'doh';
    process.env.PARITY_MANAGED_DOH_URL = RESOLVER;
    const admin = await proAdmin();
    const d = await challenge(admin, 'https://api.customer-co.com', 'dns');
    let address = '93.184.216.34';
    const recorder = record((name, type) => {
      if (type === 'TXT') return { Status: 0, Answer: [{ name, type: 5, data: 'canary-cname.attacker.example.org.' }, { name, type: 16, data: `"${d.challenge.dns.value}"` }] };
      return type === 'A' ? { Status: 0, Answer: [{ name, type: 1, data: address }] } : { Status: 0 };
    });
    expect((await check(admin, d.id)).body.destination.status).toBe('verified');
    // Overdue, and the name now resolves to the metadata address: the re-check revokes, and connects to nothing.
    await query('UPDATE parity.managed_destinations SET last_checked_at = $1', [Date.now() - 9 * 24 * 60 * 60 * 1000]);
    address = '169.254.169.254';
    setInternalTokenForTests('cron-token');
    const cron = await runCron(new Request('http://localhost/api/internal/cron', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    expect(cron.managed).toMatchObject({ destinations_rechecked: 1 });
    expect((await query<{ status: string }>('SELECT status FROM parity.managed_destinations'))[0]!.status).toBe('revoked');
    expect(recorder.fetches.map((url) => `${url.searchParams.get('type')} ${url.searchParams.get('name')}`)).toEqual([
      'TXT _parity-challenge.api.customer-co.com',
      'A api.customer-co.com',
      'AAAA api.customer-co.com',
      'TXT _parity-challenge.api.customer-co.com',
      'A api.customer-co.com',
      'AAAA api.customer-co.com',
    ]);
    for (const url of recorder.fetches) expect(url.origin + url.pathname).toBe(RESOLVER);
    expect(recorder.sockets).toEqual([]);
  });
});
