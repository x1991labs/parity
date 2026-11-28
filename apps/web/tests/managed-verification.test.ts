/**
 * Destination verification (MANAGED_EXECUTION.md §5.1), through the real
 * route handlers, with the local DNS zone and the local HTTP probe: no
 * network. These are destination-security tests: all of them must pass before
 * managed execution is exposed to anyone.
 */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { createDohResolver, localDnsZone, parseTxtData, readDohAnswer, setDnsResolverForTests, type DnsResolver } from '../src/server/adapters/dns/index.ts';
import { PROBE_MAX_BYTES, createFetchProbe, localProbeWeb } from '../src/server/adapters/probe/index.ts';
import { runCron } from '../src/server/cron.ts';
import { exec, query } from '../src/server/db.ts';
import { recheckDueDestinations, requireVerifiedDestination } from '../src/server/managed/verification.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';
import { actor, auditActions, call, colleague, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import { challenge, check, destinationsPath, enableManaged, newKeys, publish, serveToken, verified } from './managed-helpers.ts';

const KEYS = newKeys();
const DAY = 24 * 60 * 60 * 1000;
const API = 'https://api.acme-shop.com';

beforeEach(async () => {
  await resetDb();
  enableManaged(KEYS);
});
afterAll(shutdown);

async function proAdmin(plan: 'free' | 'pro' | 'team' = 'pro'): Promise<Actor> {
  const admin = await actor();
  await setPlan(admin.orgId, plan);
  return admin;
}

const rowOf = async (id: string): Promise<any> => (await query('SELECT * FROM parity.managed_destinations WHERE id = $1', [id]))[0];

describe('a challenge', () => {
  test('is issued for an exact origin, with a DNS record and a well-known URL that does not contain the token', async () => {
    const admin = await proAdmin();
    const res = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: `${API}:8443`, method: 'http' } });
    expect(res.status).toBe(201);
    const d = res.body.destination;
    expect(d).toMatchObject({ origin: `${API}:8443`, scheme: 'https', host: 'api.acme-shop.com', port: 8443, status: 'pending', method: 'http', methods_allowed: ['dns', 'http'], verified_until: null });
    expect(d.challenge.dns).toEqual({ name: '_parity-challenge.api.acme-shop.com', type: 'TXT', value: `parity-challenge=${d.challenge.http.body}` });
    expect(d.challenge.http.url).toMatch(/^https:\/\/api\.acme-shop\.com:8443\/\.well-known\/parity-challenge\/[0-9a-f]{32}$/);
    expect(d.challenge.http.body).toMatch(/^pc_[0-9a-f]{64}$/);
    expect(d.challenge.http.url).not.toContain(d.challenge.http.body);
    expect(await auditActions(admin.orgId)).toContain('managed.destination.challenge_created');
    // Nothing was sent anywhere to issue it.
    expect(localDnsZone().queries).toEqual([]);
    expect(localProbeWeb().requests).toEqual([]);
  });

  test('asking again returns the same challenge; another port is another destination with another token', async () => {
    const admin = await proAdmin();
    const first = await challenge(admin, API);
    const again = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: API } });
    expect(again.status).toBe(200);
    expect(again.body.destination.challenge).toEqual(first.challenge);
    const other = await challenge(admin, `${API}:8443`);
    expect(other.id).not.toBe(first.id);
    expect(other.challenge.dns.value).not.toBe(first.challenge.dns.value);
    const list = await call('GET', destinationsPath(admin), { cookie: admin.cookie });
    expect(list.body.destinations).toHaveLength(2);
    expect(list.body.verification_days).toBe(30);
  });

  test('is refused for anything that cannot be a destination, and nothing is stored', async () => {
    const admin = await proAdmin();
    const cases: [string, string][] = [
      ['https://10.0.0.5', 'address_literal'],
      ['https://[::ffff:169.254.169.254]', 'address_literal'],
      ['https://2130706433', 'address_literal'],
      ['https://localhost:8080', 'denied_host_name'],
      ['https://billing.internal', 'denied_host_name'],
      ['https://parity.x1991labs.com', 'denied_host_name'],
      ['https://*.acme-shop.com', 'denied_host_name'],
      ['https://co.uk', 'public_suffix'],
      ['https://herokuapp.com', 'public_suffix'],
      ['https://api.acme-shop.com/v1', 'not_an_origin'],
      ['https://user:pw@api.acme-shop.com', 'userinfo'],
      ['ftp://api.acme-shop.com', 'scheme'],
    ];
    for (const [url, reason] of cases) {
      const res = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url } });
      expect(res.status, url).toBe(400);
      expect(res.body.error, url).toMatchObject({ code: 'destination_refused', reason });
    }
    // This application's own host, wherever it is deployed, is refused as well.
    process.env.PARITY_APP_URL = 'https://app.parity-hosted.dev';
    const own = await call('POST', destinationsPath(admin), { cookie: admin.cookie, origin: 'https://app.parity-hosted.dev', body: { url: 'https://app.parity-hosted.dev' } });
    expect(own.body.error).toMatchObject({ code: 'destination_refused', reason: 'denied_host_name' });
    expect(await query('SELECT id FROM parity.managed_destinations')).toEqual([]);
  });

  test('the operator can refuse more names by configuration', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_DENY_HOST_SUFFIXES = 'partner-bank.com, gov.example.org';
    const res = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: 'https://api.partner-bank.com' } });
    expect(res.body.error).toMatchObject({ code: 'destination_refused', reason: 'denied_host_name' });
  });

  test('a workspace cannot hold an unbounded number of destinations', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_MAX_DESTINATIONS = '2';
    await challenge(admin, 'https://a.acme-shop.com');
    await challenge(admin, 'https://b.acme-shop.com');
    const res = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: 'https://c.acme-shop.com' } });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('destination_limit');
  });
});

describe('stronger verification where the threat model warrants it', () => {
  test('a name under a shared platform cannot use the HTTP token', async () => {
    const admin = await proAdmin();
    for (const url of ['https://acme-api.herokuapp.com', 'https://acme.vercel.app', 'https://acme.github.io', 'https://abc.ngrok-free.app']) {
      const res = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url, method: 'http' } });
      expect(res.status, url).toBe(400);
      expect(res.body.error, url).toMatchObject({ code: 'verification_method_refused', methods_allowed: ['dns'] });
    }
    const dns = await challenge(admin, 'https://acme.vercel.app', 'dns');
    expect(dns).toMatchObject({ methods_allowed: ['dns'], http_refusal: expect.stringMatching(/shared platform/) });
    expect(dns.challenge.http).toBeNull();
  });

  test('a plain-http origin needs an explicit opt-in and the DNS record', async () => {
    const admin = await proAdmin();
    const silent = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: 'http://api.acme-shop.com' } });
    expect(silent.body.error).toMatchObject({ code: 'destination_refused', reason: 'plaintext_not_confirmed' });
    const http = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body: { url: 'http://api.acme-shop.com', method: 'http', allow_plaintext: true } });
    expect(http.body.error.code).toBe('verification_method_refused');
    const dns = await challenge(admin, 'http://api.acme-shop.com', 'dns', { allow_plaintext: true });
    expect(dns).toMatchObject({ scheme: 'http', port: 80, methods_allowed: ['dns'] });
    expect(dns.challenge.http).toBeNull();
  });

  test('a verification by HTTP token stops being accepted when the operator declares the suffix a shared platform', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, 'https://tenant.apps.bigcorp.com', 'http');
    publish(d, { txt: false });
    serveToken(d);
    expect((await check(admin, d.id)).body.destination.status).toBe('verified');
    process.env.PARITY_MANAGED_SHARED_PLATFORM_SUFFIXES = 'apps.bigcorp.com';
    const again = await check(admin, d.id);
    expect(again.body.check).toMatchObject({ outcome: 'mismatch', code: 'method_not_accepted' });
    expect(again.body.destination.status).toBe('revoked');
  });
});

describe('the DNS method', () => {
  test('verifies when the TXT record holds the token, and records who did it', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, API);
    publish(d);
    const before = Date.now();
    const res = await check(admin, d.id);
    expect(res.status).toBe(200);
    expect(res.body.check).toEqual({ outcome: 'verified' });
    expect(res.body.destination).toMatchObject({ status: 'verified', method: 'dns', last_check: { outcome: 'verified' } });
    const until = Date.parse(res.body.destination.verified_until);
    expect(until).toBeGreaterThanOrEqual(before + 30 * DAY);
    expect(until).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    expect((await rowOf(d.id)).verified_by).toBe(admin.userId);
    expect((await auditActions(admin.orgId)).slice(-2)).toEqual(['managed.destination.challenge_created', 'managed.destination.verified']);
    // The resolver was asked; the host itself was sent nothing.
    expect(localDnsZone().queries).toEqual(['TXT _parity-challenge.api.acme-shop.com', 'ADDR api.acme-shop.com']);
    expect(localProbeWeb().requests).toEqual([]);
  });

  test('other TXT records beside the right one do not matter', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, API);
    publish(d);
    localDnsZone().txt.set(d.challenge.dns.name, ['v=spf1 -all', 'parity-challenge=pc_someone-elses', ` ${d.challenge.dns.value} `]);
    expect((await check(admin, d.id)).body.destination.status).toBe('verified');
  });

  test('does not verify without the record, with another token, or with the token at another name', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, API);
    publish(d, { txt: false });
    expect((await check(admin, d.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'record_missing' });
    localDnsZone().txt.set(d.challenge.dns.name, ['parity-challenge=pc_0000', d.challenge.dns.value.slice(0, -1), d.challenge.dns.value.replace('parity-challenge=', '')]);
    expect((await check(admin, d.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'record_mismatch' });
    // At the host itself, at the parent's challenge name, at a sub-domain's: none of them is this origin's.
    localDnsZone().txt.clear();
    for (const name of ['api.acme-shop.com', '_parity-challenge.acme-shop.com', '_parity-challenge.v2.api.acme-shop.com']) localDnsZone().txt.set(name, [d.challenge.dns.value]);
    const res = await check(admin, d.id);
    expect(res.body.check).toMatchObject({ outcome: 'mismatch', code: 'record_missing' });
    expect(res.body.destination.status).toBe('pending');
    expect(res.body.destination.verified_until).toBeNull();
  });

  test('a host that resolves to a non-public address is not verified, whatever its TXT record says', async () => {
    const admin = await proAdmin();
    for (const [index, address] of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'fd00:ec2::254', 'fe80::1', '192.168.1.10'].entries()) {
      const d = await challenge(admin, `https://h${index}.acme-shop.com`);
      publish(d, { address });
      const res = await check(admin, d.id);
      expect(res.body.check, address).toMatchObject({ outcome: 'mismatch', code: 'address_not_public' });
      expect(res.body.destination.status, address).toBe('pending');
    }
    // One private address among public ones refuses the name; so does having no address at all.
    const mixed = await challenge(admin, 'https://mixed.acme-shop.com');
    publish(mixed, { address: ['93.184.216.34', '2606:2800:220:1::1', '10.0.0.5'] });
    expect((await check(admin, mixed.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'address_not_public' });
    const none = await challenge(admin, 'https://none.acme-shop.com');
    publish(none, { address: [] });
    expect((await check(admin, none.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'no_address' });
  });

  test('the operator\'s own address blocks are refused too', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_DENY_CIDRS = '34.120.0.0/16';
    const d = await challenge(admin, API);
    publish(d, { address: '34.120.9.9' });
    expect((await check(admin, d.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'address_not_public' });
  });
});

describe('the well-known HTTP method', () => {
  async function httpChallenge(admin: Actor, url = API): Promise<any> {
    const d = await challenge(admin, url, 'http');
    publish(d, { txt: false });
    return d;
  }

  test('verifies when the exact URL answers 200 text/plain with the token; one request, to that URL', async () => {
    const admin = await proAdmin();
    const d = await httpChallenge(admin, `${API}:8443`);
    serveToken(d);
    const res = await check(admin, d.id);
    expect(res.body.check).toEqual({ outcome: 'verified' });
    expect(res.body.destination).toMatchObject({ status: 'verified', method: 'http' });
    expect(localProbeWeb().requests).toEqual([d.challenge.http.url]);
    expect(localDnsZone().queries).toEqual(['ADDR api.acme-shop.com']);
  });

  test('a redirect is never followed, to anywhere', async () => {
    const admin = await proAdmin();
    const d = await httpChallenge(admin);
    for (const status of [301, 302, 303, 307, 308]) {
      // Even a redirect to a place that would answer with the token.
      localProbeWeb().responses.set(d.challenge.http.url, { status, headers: { location: 'https://evil.example.org/token' }, body: d.challenge.http.body });
      localProbeWeb().responses.set('https://evil.example.org/token', { status: 200, body: d.challenge.http.body });
      process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
      const res = await check(admin, d.id);
      expect(res.body.check, String(status)).toMatchObject({ outcome: 'mismatch', code: 'redirect' });
    }
    expect(localProbeWeb().requests.every((url) => url === d.challenge.http.url)).toBe(true);
    expect((await rowOf(d.id)).status).toBe('pending');
  });

  test('anything but 200 text/plain with exactly the token is refused: an echo of the URL, HTML, a longer body', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
    const d = await httpChallenge(admin);
    const token = d.challenge.http.body as string;
    const cases: [any, string][] = [
      [{ status: 404, body: token }, 'http_status'],
      [{ status: 500, body: token }, 'http_status'],
      [{ status: 206, body: token }, 'http_status'],
      [{ status: 200, contentType: 'text/html', body: token }, 'content_type'],
      [{ status: 200, contentType: 'application/json', body: JSON.stringify(token) }, 'content_type'],
      [{ status: 200, contentType: null, body: token }, 'content_type'],
      // A page that reflects the request path: the path holds the challenge id, never the token.
      [{ status: 200, body: `Not found: ${d.challenge.http.url}` }, 'token_mismatch'],
      [{ status: 200, body: `${token} and more` }, 'token_mismatch'],
      [{ status: 200, body: token.slice(0, -1) }, 'token_mismatch'],
      [{ status: 200, body: token.toUpperCase() }, 'token_mismatch'],
      [{ status: 200, body: '' }, 'token_mismatch'],
      [{ status: 200, body: `${token}\n${'x'.repeat(PROBE_MAX_BYTES)}` }, 'token_mismatch'],
    ];
    for (const [response, code] of cases) {
      localProbeWeb().responses.set(d.challenge.http.url, response);
      expect((await check(admin, d.id)).body.check, JSON.stringify(response).slice(0, 80)).toMatchObject({ outcome: 'mismatch', code });
    }
    expect((await rowOf(d.id)).status).toBe('pending');
  });

  test('no request is sent to a host that resolves to a non-public address', async () => {
    const admin = await proAdmin();
    for (const [index, address] of ['10.0.0.5', '169.254.169.254', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', 'fd00:ec2::254'].entries()) {
      const d = await challenge(admin, `https://p${index}.acme-shop.com`, 'http');
      publish(d, { txt: false, address });
      serveToken(d);
      expect((await check(admin, d.id)).body.check, address).toMatchObject({ outcome: 'mismatch', code: 'address_not_public' });
    }
    expect(localProbeWeb().requests).toEqual([]);
  });

  test('no request is sent when the addresses cannot be looked up; that proves nothing and verifies nothing', async () => {
    const admin = await proAdmin();
    const d = await httpChallenge(admin);
    serveToken(d);
    localDnsZone().unavailable.add('api.acme-shop.com');
    const res = await check(admin, d.id);
    expect(res.body.check.outcome).toBe('unavailable');
    expect(res.body.destination.status).toBe('pending');
    expect(localProbeWeb().requests).toEqual([]);
  });

  test('the real probe: https only, redirect not followed, credentials omitted, body capped while streaming', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(700).fill(120));
      },
    });
    const responses: Record<string, () => Response> = {
      'https://a.example.org/ok': () => new Response('pc_token\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
      'https://a.example.org/moved': () => new Response(null, { status: 302, headers: { location: 'https://b.example.org/' } }),
      'https://a.example.org/endless': () => new Response(big, { status: 200, headers: { 'content-type': 'text/plain' } }),
    };
    const probe = createFetchProbe((async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      const make = responses[url];
      if (!make) throw new TypeError(`fetch failed for ${url} with secret detail`);
      return make();
    }) as unknown as typeof fetch);
    expect(await probe.get('https://a.example.org/ok')).toEqual({ status: 'response', httpStatus: 200, contentType: 'text/plain', body: 'pc_token\n', truncated: false });
    expect(seen[0]!.init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' });
    expect(new Headers(seen[0]!.init.headers).get('user-agent')).toMatch(/^parity-verification\//);
    expect(new Headers(seen[0]!.init.headers).has('authorization')).toBe(false);
    expect(await probe.get('https://a.example.org/moved')).toMatchObject({ status: 'response', httpStatus: 302 });
    expect(seen.map((s) => s.url)).not.toContain('https://b.example.org/');
    const endless = await probe.get('https://a.example.org/endless');
    expect(endless).toMatchObject({ status: 'response', truncated: true });
    expect((endless as { body: string }).body.length).toBeLessThanOrEqual(PROBE_MAX_BYTES);
    // Plain http is never fetched, and an error says nothing about the URL.
    expect(await probe.get('http://a.example.org/ok')).toMatchObject({ status: 'unreachable' });
    const failed = await probe.get('https://a.example.org/down');
    expect(failed.status).toBe('unreachable');
    expect(JSON.stringify(failed)).not.toMatch(/example\.org|secret/);
    expect(seen.map((s) => s.url)).not.toContain('http://a.example.org/ok');
  });
});

describe('ownership scope', () => {
  test('a verification covers one scheme, one host and one port, and nothing near it', async () => {
    const admin = await proAdmin();
    await verified(admin, API);
    const now = Date.now();
    await expect(requireVerifiedDestination(admin.orgId, { scheme: 'https', host: 'api.acme-shop.com', port: 443 }, now)).resolves.toMatchObject({ status: 'verified' });
    const near: [string, string, number][] = [
      ['https', 'api.acme-shop.com', 8443],
      ['http', 'api.acme-shop.com', 443],
      ['http', 'api.acme-shop.com', 80],
      ['https', 'v2.api.acme-shop.com', 443],
      ['https', 'acme-shop.com', 443],
      ['https', 'staging.acme-shop.com', 443],
      ['https', 'api.acme-shop.com.evil.example.org', 443],
    ];
    for (const [scheme, host, port] of near) {
      await expect(requireVerifiedDestination(admin.orgId, { scheme: scheme as 'https', host, port }, now), `${scheme}://${host}:${port}`).rejects.toMatchObject({ status: 403, code: 'destination_not_verified' });
    }
  });

  test('another workspace must verify the same origin itself, with its own token', async () => {
    const a = await proAdmin();
    const b = await proAdmin();
    const da = await verified(a, API);
    // B has no claim on A's verification.
    await expect(requireVerifiedDestination(b.orgId, { scheme: 'https', host: 'api.acme-shop.com', port: 443 }, Date.now())).rejects.toMatchObject({ code: 'destination_not_verified' });
    const db = await challenge(b, API);
    expect(db.id).not.toBe(da.id);
    expect(db.challenge.dns.value).not.toBe(da.challenge.dns.value);
    // A's record is published; B's is not: B's check fails although the host is "verified" for A.
    expect((await check(b, db.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'record_mismatch' });
    // B cannot check, see or revoke A's destination.
    expect((await check(b, da.id)).status).toBe(404);
    expect((await call('DELETE', `${destinationsPath(b)}/${da.id}`, { cookie: b.cookie })).status).toBe(404);
    expect((await call('POST', `/api/orgs/${a.orgId}/managed/destinations/${da.id}/check`, { cookie: b.cookie })).status).toBe(404);
    expect((await call('GET', destinationsPath(b), { cookie: b.cookie })).body.destinations.map((d: any) => d.id)).toEqual([db.id]);
    expect((await rowOf(da.id)).status).toBe('verified');
  });

  test('only an admin issues, checks and revokes; a member can read; Free cannot use it at all', async () => {
    const admin = await proAdmin('team');
    const member = await colleague(admin);
    const d = await verified(admin, API);
    expect((await call('GET', destinationsPath(member), { cookie: member.cookie })).status).toBe(200);
    expect((await call('POST', destinationsPath(member), { cookie: member.cookie, body: { url: 'https://b.acme-shop.com' } })).status).toBe(403);
    expect((await check(member, d.id)).status).toBe(403);
    expect((await call('DELETE', `${destinationsPath(member)}/${d.id}`, { cookie: member.cookie })).status).toBe(403);
    const free = await proAdmin('free');
    for (const res of [await call('GET', destinationsPath(free), { cookie: free.cookie }), await call('POST', destinationsPath(free), { cookie: free.cookie, body: { url: API } })]) {
      expect(res.status).toBe(402);
      expect(res.body.error).toMatchObject({ code: 'plan_required', capability: 'managed_execution' });
    }
    expect((await call('GET', destinationsPath(admin))).status).toBe(401);
  });
});

describe('expiry and re-checks', () => {
  test('a verification expires 30 days after its last successful check and then authorises nothing', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    const origin = { scheme: 'https' as const, host: 'api.acme-shop.com', port: 443 };
    const verifiedAt = (await rowOf(d.id)).verified_at as number;
    await expect(requireVerifiedDestination(admin.orgId, origin, verifiedAt + 30 * DAY - 1000)).resolves.toBeTruthy();
    await expect(requireVerifiedDestination(admin.orgId, origin, verifiedAt + 30 * DAY + 1)).rejects.toMatchObject({ status: 403, code: 'destination_expired' });
    // Stored as it is; reported as expired.
    await exec('UPDATE parity.managed_destinations SET verified_until = $2 WHERE id = $1', [d.id, Date.now() - 1000]);
    const list = await call('GET', destinationsPath(admin), { cookie: admin.cookie });
    expect(list.body.destinations[0].status).toBe('expired');
    await expect(requireVerifiedDestination(admin.orgId, origin, Date.now())).rejects.toMatchObject({ code: 'destination_expired' });
  });

  test('the period is configuration, not a constant', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_VERIFICATION_DAYS = '7';
    const d = await verified(admin, API);
    const row = await rowOf(d.id);
    expect(row.verified_until - row.verified_at).toBe(7 * DAY);
  });

  test('a successful re-check extends it; an expired one is renewed by the record that is still published', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    await exec('UPDATE parity.managed_destinations SET verified_until = $2 WHERE id = $1', [d.id, Date.now() - DAY]);
    const res = await check(admin, d.id);
    expect(res.body.destination.status).toBe('verified');
    expect(Date.parse(res.body.destination.verified_until)).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(await auditActions(admin.orgId)).toContain('managed.destination.rechecked');
  });

  test('a failed re-check revokes at once, and a revoked verification needs a new challenge with a new token', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    localDnsZone().txt.delete(d.challenge.dns.name);
    const res = await check(admin, d.id);
    expect(res.body.check).toMatchObject({ outcome: 'mismatch', code: 'record_missing' });
    expect(res.body.destination).toMatchObject({ status: 'revoked', verified_until: null, challenge: null, revoked_reason: expect.stringMatching(/Re-check failed/) });
    await expect(requireVerifiedDestination(admin.orgId, { scheme: 'https', host: 'api.acme-shop.com', port: 443 }, Date.now())).rejects.toMatchObject({ code: 'destination_revoked' });
    expect(await auditActions(admin.orgId)).toContain('managed.destination.revoked');
    // Putting the old record back does not bring it back.
    publish(d);
    expect((await check(admin, d.id)).status).toBe(409);
    const fresh = await challenge(admin, API);
    expect(fresh.id).toBe(d.id);
    expect(fresh.status).toBe('pending');
    expect(fresh.challenge.dns.value).not.toBe(d.challenge.dns.value);
    expect((await check(admin, fresh.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'record_mismatch' });
  });

  test('a verified host whose DNS now points at a private address is revoked by the re-check', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    localDnsZone().addresses.set('api.acme-shop.com', ['10.0.0.5']);
    const res = await check(admin, d.id);
    expect(res.body.check).toMatchObject({ outcome: 'mismatch', code: 'address_not_public' });
    expect(res.body.destination.status).toBe('revoked');
  });

  test('a re-check that could not get an answer neither extends nor revokes', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    const before = await rowOf(d.id);
    localDnsZone().unavailable.add(d.challenge.dns.name);
    const res = await check(admin, d.id);
    expect(res.body.check.outcome).toBe('unavailable');
    const after = await rowOf(d.id);
    expect(after.status).toBe('verified');
    expect(after.verified_until).toBe(before.verified_until);
    expect(after.last_check_outcome).toBe('unavailable');
  });

  test('an admin can revoke; revoking is idempotent and audited', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    const res = await call('DELETE', `${destinationsPath(admin)}/${d.id}`, { cookie: admin.cookie });
    expect(res.body.destination).toMatchObject({ status: 'revoked', revoked_reason: 'Revoked by an administrator.' });
    expect((await call('DELETE', `${destinationsPath(admin)}/${d.id}`, { cookie: admin.cookie })).status).toBe(200);
    expect((await auditActions(admin.orgId)).filter((a) => a === 'managed.destination.revoked')).toHaveLength(1);
    expect((await call('DELETE', `${destinationsPath(admin)}/dst_nope`, { cookie: admin.cookie })).status).toBe(404);
  });

  test('a challenge nobody met expires', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, API);
    publish(d);
    await exec('UPDATE parity.managed_destinations SET challenge_expires_at = $2 WHERE id = $1', [d.id, Date.now() - 1]);
    const res = await check(admin, d.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('challenge_expired');
    expect((await challenge(admin, API)).challenge.dns.value).not.toBe(d.challenge.dns.value);
  });

  test('the periodic job re-checks what is due: extends what still holds, revokes what does not, leaves what it could not ask', async () => {
    const admin = await proAdmin();
    const holds = await verified(admin, 'https://a.acme-shop.com');
    const gone = await verified(admin, 'https://b.acme-shop.com');
    const down = await verified(admin, 'https://c.acme-shop.com');
    const recent = await verified(admin, 'https://d.acme-shop.com');
    const old = Date.now() - 8 * DAY;
    await exec('UPDATE parity.managed_destinations SET last_checked_at = $1, verified_until = $2 WHERE id <> $3', [old, old + 30 * DAY, recent.id]);
    localDnsZone().txt.delete(gone.challenge.dns.name);
    localDnsZone().unavailable.add(down.challenge.dns.name);
    localDnsZone().queries.length = 0;

    expect(await recheckDueDestinations()).toEqual({ checked: 3, extended: 1, revoked: 1, unavailable: 1 });
    expect((await rowOf(holds.id)).verified_until).toBeGreaterThan(Date.now() + 29 * DAY);
    expect((await rowOf(gone.id)).status).toBe('revoked');
    expect((await rowOf(down.id))).toMatchObject({ status: 'verified', verified_until: old + 30 * DAY });
    // The one checked recently was not asked about again.
    expect(localDnsZone().queries.some((q) => q.includes('d.acme-shop.com'))).toBe(false);
    // Nothing is due any more: the one that could not be asked is tried again after the same interval, not at once.
    expect((await recheckDueDestinations()).checked).toBe(0);
    const audit = await query<{ action: string; actor_user_id: string | null; metadata: any }>(`SELECT action, actor_user_id, metadata FROM parity.audit_log WHERE action = 'managed.destination.revoked'`);
    expect(audit).toEqual([{ action: 'managed.destination.revoked', actor_user_id: null, metadata: expect.objectContaining({ cause: 'recheck_failed' }) }]);
  });

  test('the periodic job re-checks only while the gate is open', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    await exec('UPDATE parity.managed_destinations SET last_checked_at = $1', [Date.now() - 8 * DAY]);
    localDnsZone().txt.delete(d.challenge.dns.name);
    setInternalTokenForTests('cron-test-token');
    const cron = (): Promise<any> => runCron(new Request('http://localhost/api/internal/cron', { method: 'POST', headers: { authorization: 'Bearer cron-test-token' } }));
    delete process.env.PARITY_MANAGED_EXECUTION;
    localDnsZone().queries.length = 0;
    expect((await cron()).managed).toMatchObject({ destinations_rechecked: 0 });
    expect(localDnsZone().queries).toEqual([]);
    process.env.PARITY_MANAGED_EXECUTION = '1';
    expect((await cron()).managed).toMatchObject({ destinations_rechecked: 1, destinations_revoked: 1 });
  });
});

describe('a workspace cannot make this service send many requests to a host it has not verified', () => {
  test('checks are limited per destination per hour, and a limited check sends nothing', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, API, 'http');
    publish(d, { txt: false });
    for (let i = 0; i < 6; i++) expect((await check(admin, d.id)).status, `attempt ${i + 1}`).toBe(200);
    const sent = localProbeWeb().requests.length;
    expect(sent).toBe(6);
    for (let i = 0; i < 5; i++) {
      const limited = await check(admin, d.id);
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('verification_rate_limited');
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(localProbeWeb().requests.length).toBe(sent);
    // The next hour allows it again.
    await exec('UPDATE parity.managed_check_counters SET window_start = window_start - 3600000');
    expect((await check(admin, d.id)).status).toBe(200);
  });

  test('checks are limited per workspace, and per host name across all workspaces', async () => {
    process.env.PARITY_MANAGED_CHECKS_PER_ORG_PER_HOUR = '3';
    const admin = await proAdmin();
    const many = [];
    for (let i = 0; i < 4; i++) many.push(await challenge(admin, `https://h${i}.acme-shop.com`, 'http'));
    for (const d of many.slice(0, 3)) expect((await check(admin, d.id)).status).toBe(200);
    expect((await check(admin, many[3].id)).status).toBe(429);

    // Many accounts, one victim host: the host's own limit holds across them.
    process.env.PARITY_MANAGED_CHECKS_PER_ORG_PER_HOUR = '60';
    process.env.PARITY_MANAGED_CHECKS_PER_HOST_PER_HOUR = '4';
    localProbeWeb().requests.length = 0;
    let allowed = 0;
    for (let i = 0; i < 7; i++) {
      const other = await proAdmin();
      const d = await challenge(other, 'https://victim.example.org', 'http');
      localDnsZone().addresses.set('victim.example.org', ['93.184.216.34']);
      const res = await check(other, d.id);
      if (res.status === 200) allowed++;
      else expect(res.status).toBe(429);
    }
    expect(allowed).toBe(4);
    expect(localProbeWeb().requests.length).toBe(4);
  });
});

describe('the DNS-over-HTTPS resolver (parsing; the network is never used here)', () => {
  test('reads TXT presentation form, joins character strings, and tells "none" from "could not ask"', () => {
    expect(parseTxtData('"parity-challenge=pc_abc"')).toBe('parity-challenge=pc_abc');
    expect(parseTxtData('"parity-chall" "enge=pc_abc"')).toBe('parity-challenge=pc_abc');
    expect(parseTxtData('"a\\"b" "c\\\\d\\065"')).toBe('a"bc\\dA');
    expect(parseTxtData('unquoted')).toBe('unquoted');
    expect(readDohAnswer({ Status: 0, Answer: [{ name: 'x', type: 16, data: '"v=spf1 -all"' }, { name: 'x', type: 5, data: 'cname.example.' }] }, 'TXT')).toEqual({ status: 'ok', records: ['v=spf1 -all'] });
    expect(readDohAnswer({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }, 'A')).toEqual({ status: 'ok', records: ['93.184.216.34'] });
    expect(readDohAnswer({ Status: 3 }, 'TXT')).toEqual({ status: 'none' });
    expect(readDohAnswer({ Status: 0 }, 'TXT')).toEqual({ status: 'none' });
    expect(readDohAnswer({ Status: 2 }, 'TXT').status).toBe('unavailable');
    expect(readDohAnswer(null, 'TXT').status).toBe('unavailable');
    expect(readDohAnswer({ nonsense: true }, 'A').status).toBe('unavailable');
  });

  test('asks the resolver, never the host; half an address answer is no answer', async () => {
    const asked: string[] = [];
    const answers: Record<string, unknown> = {
      'api.acme-shop.com A': { Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] },
      'api.acme-shop.com AAAA': { Status: 0, Answer: [{ type: 28, data: '2606:2800:220:1::1' }] },
      'half.acme-shop.com A': { Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] },
      '_parity-challenge.api.acme-shop.com TXT': { Status: 0, Answer: [{ type: 16, data: '"parity-challenge=pc_abc"' }] },
    };
    const resolver: DnsResolver = createDohResolver('https://resolver.example.net/dns-query', (async (url: URL, init: RequestInit) => {
      asked.push(url.toString());
      expect(new Headers(init.headers).get('accept')).toBe('application/dns-json');
      const answer = answers[`${url.searchParams.get('name')} ${url.searchParams.get('type')}`];
      return answer ? new Response(JSON.stringify(answer)) : new Response('upstream down', { status: 502 });
    }) as unknown as typeof fetch);
    expect(await resolver.txt('_parity-challenge.API.acme-shop.com.')).toEqual({ status: 'ok', records: ['parity-challenge=pc_abc'] });
    expect(await resolver.addresses('api.acme-shop.com')).toEqual({ status: 'ok', records: ['93.184.216.34', '2606:2800:220:1::1'] });
    expect((await resolver.addresses('half.acme-shop.com')).status).toBe('unavailable');
    expect(asked.every((url) => url.startsWith('https://resolver.example.net/dns-query?'))).toBe(true);
    // Wired in as the resolver, an outage verifies nothing.
    setDnsResolverForTests(resolver);
    const admin = await proAdmin();
    const d = await challenge(admin, 'https://down.acme-shop.com');
    expect((await check(admin, d.id)).body.check.outcome).toBe('unavailable');
  });
});
