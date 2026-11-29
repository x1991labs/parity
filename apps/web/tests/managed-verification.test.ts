/**
 * Destination verification (MANAGED_EXECUTION.md §5.1), through the real
 * route handlers, with the local DNS zone and a stand-in executor that
 * carries out the well-known HTTP check as a signed probe: no network. These
 * are destination-security tests: all of them must pass before managed
 * execution is exposed to anyone.
 *
 * The probe protocol itself, shared-platform names and the proof that this
 * application contacts no customer host are in managed-probes.test.ts and
 * managed-boundary.test.ts.
 */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { createDohResolver, localDnsZone, parseTxtData, readDohAnswer, setDnsResolverForTests, type DnsResolver } from '../src/server/adapters/dns/index.ts';
import { runCron } from '../src/server/cron.ts';
import { exec, query } from '../src/server/db.ts';
import { authorisedUntil, effectiveStatus, recheckDueDestinations, requireVerifiedDestination, standing } from '../src/server/managed/verification.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';
import { actor, auditActions, call, colleague, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import { PROBE_MAX_BODY_BYTES } from '../src/server/managed/wire.ts';
import { challenge, check, connectProbeExecutor, destinationOf, destinationsPath, enableManaged, executorRound, httpCheck, newKeys, probeRows, publish, serveToken, standInWeb, verified } from './managed-helpers.ts';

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
    expect(d.challenge.http.body).toMatch(/^pc1_[0-9a-f]{32}_[0-9a-f]{64}$/);
    expect(d.challenge.http.url).not.toContain(d.challenge.http.body);
    expect(await auditActions(admin.orgId)).toContain('managed.destination.challenge_created');
    // Nothing was sent anywhere to issue it.
    expect(localDnsZone().queries).toEqual([]);
    expect(await probeRows()).toEqual([]);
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
    expect(list.body.shared_platform_verification_hours).toBe(8);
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
      ['http://api.acme-shop.com', 'plaintext_unsupported'],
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

describe('plain http is not a managed-execution destination', () => {
  test('an http origin is refused with the reason, whatever the caller adds, and nothing is stored', async () => {
    const admin = await proAdmin();
    for (const body of [
      { url: 'http://api.acme-shop.com' },
      { url: 'http://api.acme-shop.com', method: 'dns' },
      { url: 'http://api.acme-shop.com', method: 'http' },
      // The opt-in that used to exist is not an opt-in any more.
      { url: 'http://api.acme-shop.com:8080', method: 'dns', allow_plaintext: true },
      { url: 'HTTP://api.acme-shop.com', allow_plaintext: true },
    ]) {
      const res = await call('POST', destinationsPath(admin), { cookie: admin.cookie, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error, JSON.stringify(body)).toMatchObject({ code: 'destination_refused', reason: 'plaintext_unsupported' });
      expect(res.body.error.message).toMatch(/Plain http destinations are not supported in managed execution/);
    }
    expect(await query('SELECT id FROM parity.managed_destinations')).toEqual([]);
    expect(localDnsZone().queries).toEqual([]);
  });

  test('an http row cannot be stored, and one that somehow exists authorises nothing and has no standing', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, API);
    // The database refuses the row an earlier build could have written.
    await expect(exec(`UPDATE parity.managed_destinations SET scheme = 'http', port = 80 WHERE id = $1`, [d.id])).rejects.toThrow(/managed_destinations_https_only/);
    // And the application does not rely on that: the same row, as data, authorises nothing.
    const row = { ...(await rowOf(d.id)), scheme: 'http', port: 80 };
    expect(row.status).toBe('verified');
    expect(authorisedUntil(row)).toBeNull();
    expect(effectiveStatus(row, Date.now())).toBe('expired');
    expect(standing(row)).toMatchObject({ outcome: 'mismatch', code: 'host_refused', detail: expect.stringMatching(/Plain http/) });
    // Asking for the origin is refused before any row is looked at.
    for (const port of [80, 443]) {
      await expect(requireVerifiedDestination(admin.orgId, { scheme: 'http', host: 'api.acme-shop.com', port }, Date.now())).rejects.toMatchObject({ status: 403, code: 'destination_refused' });
    }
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
    // The resolver was asked; the host itself was sent nothing, by anyone.
    expect(localDnsZone().queries).toEqual(['TXT _parity-challenge.api.acme-shop.com', 'ADDR api.acme-shop.com']);
    expect(await probeRows()).toEqual([]);
    expect(standInWeb().requests).toEqual([]);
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

describe('the well-known HTTP method (carried out by the executor, never by this application)', () => {
  const httpChallenge = (admin: Actor, url = API): Promise<any> => challenge(admin, url, 'http');

  test('verifies when the exact URL answers 200 text/plain with the token; one request, to that URL, by the executor', async () => {
    const admin = await proAdmin();
    const d = await httpChallenge(admin, `${API}:8443`);
    serveToken(d);
    await connectProbeExecutor(KEYS);
    const accepted = await check(admin, d.id);
    // Accepted, not answered: this application has asked nobody anything.
    expect(accepted.status).toBe(202);
    expect(accepted.body.check).toEqual({ outcome: 'pending', probe_id: expect.stringMatching(/^prb_/) });
    expect(accepted.body.destination).toMatchObject({ status: 'pending', pending_check: { probe_id: accepted.body.check.probe_id } });
    expect(standInWeb().requests).toEqual([]);
    expect(localDnsZone().queries).toEqual([]);

    const [round] = await executorRound(KEYS);
    expect(round!.facts).toEqual({ answered: true, matched: true, address: '93.184.216.34', failure: 'none' });
    expect(round!.ack.body).toEqual({ accepted: true, duplicate: false });
    expect(standInWeb().requests).toEqual([{ url: d.challenge.http.url, address: '93.184.216.34' }]);
    const after = await destinationOf(admin, d.id);
    expect(after).toMatchObject({ status: 'verified', method: 'http', pending_check: null, last_check: { outcome: 'verified' } });
    expect((await rowOf(d.id)).verified_by).toBe(admin.userId);
    expect((await auditActions(admin.orgId)).slice(-4)).toEqual(['managed.destination.challenge_created', 'managed.destination.probe_requested', 'managed.destination.probe_dispatched', 'managed.destination.verified']);
    // Still no DNS question from this side: the address was the executor's business.
    expect(localDnsZone().queries).toEqual([]);
  });

  test('a redirect is never followed, to anywhere', async () => {
    const admin = await proAdmin();
    const d = await httpChallenge(admin);
    serveToken(d);
    process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
    for (const status of [301, 302, 303, 307, 308]) {
      // Even a redirect to a place that would answer with the token.
      standInWeb().responses.set(d.challenge.http.url, { status, headers: { location: 'https://evil.example.org/token' }, body: d.challenge.http.body });
      standInWeb().responses.set('https://evil.example.org/token', { status: 200, body: d.challenge.http.body });
      const { destination } = await httpCheck(KEYS, admin, d.id);
      expect(destination.last_check, String(status)).toMatchObject({ outcome: 'mismatch', detail: expect.stringMatching(/redirect/) });
    }
    expect(standInWeb().requests.every((r) => r.url === d.challenge.http.url)).toBe(true);
    expect((await rowOf(d.id)).status).toBe('pending');
    expect((await probeRows()).map((p) => p.outcome_code)).toEqual(['redirect', 'redirect', 'redirect', 'redirect', 'redirect']);
  });

  test('anything but 200 text/plain with exactly the token is refused: an echo of the URL, HTML, a longer body', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
    const d = await httpChallenge(admin);
    serveToken(d);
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
      [{ status: 200, body: `${token}\n${'x'.repeat(PROBE_MAX_BODY_BYTES)}` }, 'token_mismatch'],
    ];
    for (const [response, code] of cases) {
      standInWeb().responses.set(d.challenge.http.url, response);
      const { accepted, destination } = await httpCheck(KEYS, admin, d.id);
      expect(accepted.status).toBe(202);
      expect(destination.last_check.outcome, JSON.stringify(response).slice(0, 80)).toBe('mismatch');
      expect((await probeRows()).at(-1).outcome_code, JSON.stringify(response).slice(0, 80)).toBe(code);
    }
    expect((await rowOf(d.id)).status).toBe('pending');
  });

  test('a host that resolves to a non-public address is sent nothing by the executor and is not verified', async () => {
    const admin = await proAdmin();
    for (const [index, address] of ['10.0.0.5', '169.254.169.254', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', 'fd00:ec2::254'].entries()) {
      const d = await challenge(admin, `https://p${index}.acme-shop.com`, 'http');
      serveToken(d, { address });
      const { destination } = await httpCheck(KEYS, admin, d.id);
      expect(destination.status, address).toBe('pending');
      expect(destination.last_check, address).toMatchObject({ outcome: 'mismatch', detail: expect.stringMatching(/not on the public internet/) });
    }
    // One private address among public ones refuses the name, as for a run.
    const mixed = await challenge(admin, 'https://mixed.acme-shop.com', 'http');
    serveToken(mixed, { address: ['93.184.216.34', '10.0.0.5'] });
    expect((await httpCheck(KEYS, admin, mixed.id)).destination.status).toBe('pending');
    expect(standInWeb().requests).toEqual([]);
  });

  test('when the executor could not look the host up or reach it, that proves nothing and verifies nothing', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
    const d = await httpChallenge(admin);
    serveToken(d);
    standInWeb().dnsDown.add('api.acme-shop.com');
    expect((await httpCheck(KEYS, admin, d.id)).destination).toMatchObject({ status: 'pending', last_check: { outcome: 'unavailable' } });
    expect(standInWeb().requests).toEqual([]);
    standInWeb().dnsDown.clear();
    for (const down of ['unreachable', 'tls'] as const) {
      standInWeb().responses.set(d.challenge.http.url, down);
      expect((await httpCheck(KEYS, admin, d.id)).destination, down).toMatchObject({ status: 'pending', last_check: { outcome: 'unavailable' } });
    }
  });

  test('a suffix the operator declares a shared platform cuts an existing verification to the short period, and it is no longer renewed by itself', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, 'https://tenant.apps.bigcorp.com', 'http');
    serveToken(d);
    const verifiedD = (await httpCheck(KEYS, admin, d.id)).destination;
    expect(verifiedD).toMatchObject({ status: 'verified', shared_platform: false });
    expect(Date.parse(verifiedD.verified_until)).toBeGreaterThan(Date.now() + 29 * DAY);

    process.env.PARITY_MANAGED_SHARED_PLATFORM_SUFFIXES = 'apps.bigcorp.com';
    const cut = await destinationOf(admin, d.id);
    expect(cut).toMatchObject({ status: 'verified', shared_platform: true });
    expect(Date.parse(cut.verified_until)).toBeLessThanOrEqual(Date.now() + 8 * 60 * 60 * 1000);
    const origin = { scheme: 'https' as const, host: 'tenant.apps.bigcorp.com', port: 443 };
    const last = (await rowOf(d.id)).last_verified_at as number;
    await expect(requireVerifiedDestination(admin.orgId, origin, last + 8 * 60 * 60 * 1000 - 1000)).resolves.toBeTruthy();
    await expect(requireVerifiedDestination(admin.orgId, origin, last + 8 * 60 * 60 * 1000 + 1)).rejects.toMatchObject({ code: 'destination_expired' });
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
      ['https', 'v2.api.acme-shop.com', 443],
      ['https', 'acme-shop.com', 443],
      ['https', 'staging.acme-shop.com', 443],
      ['https', 'api.acme-shop.com.evil.example.org', 443],
    ];
    for (const [scheme, host, port] of near) {
      await expect(requireVerifiedDestination(admin.orgId, { scheme: scheme as 'https', host, port }, now), `${scheme}://${host}:${port}`).rejects.toMatchObject({ status: 403, code: 'destination_not_verified' });
    }
    // The other scheme is not a narrower or wider scope: it is not a destination.
    for (const port of [80, 443]) {
      await expect(requireVerifiedDestination(admin.orgId, { scheme: 'http', host: 'api.acme-shop.com', port }, now)).rejects.toMatchObject({ status: 403, code: 'destination_refused' });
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

    expect(await recheckDueDestinations()).toEqual({ checked: 3, extended: 1, revoked: 1, unavailable: 1, probes_queued: 0 });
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
    standInWeb().addresses.set('api.acme-shop.com', ['93.184.216.34']);
    for (let i = 0; i < 6; i++) expect((await httpCheck(KEYS, admin, d.id)).accepted.status, `attempt ${i + 1}`).toBe(202);
    const sent = standInWeb().requests.length;
    expect(sent).toBe(6);
    for (let i = 0; i < 5; i++) {
      const limited = await check(admin, d.id);
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('verification_rate_limited');
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    // Nothing more was stored for the executor, so nothing more can be sent.
    expect(await executorRound(KEYS)).toEqual([]);
    expect(standInWeb().requests.length).toBe(sent);
    expect(await probeRows()).toHaveLength(6);
    // The next hour allows it again.
    await exec('UPDATE parity.managed_check_counters SET window_start = window_start - 3600000');
    expect((await check(admin, d.id)).status).toBe(202);
  });

  test('one probe in flight per destination: asking again while it is open adds nothing and counts nothing', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, API, 'http');
    serveToken(d);
    await connectProbeExecutor(KEYS);
    const first = await check(admin, d.id);
    for (let i = 0; i < 20; i++) {
      const again = await check(admin, d.id);
      expect(again.status).toBe(202);
      expect(again.body.check.probe_id).toBe(first.body.check.probe_id);
    }
    expect(await probeRows()).toHaveLength(1);
    expect(await query(`SELECT count FROM parity.managed_check_counters WHERE scope = 'destination'`)).toEqual([{ count: 1 }]);
    expect(await executorRound(KEYS)).toHaveLength(1);
    expect(standInWeb().requests).toHaveLength(1);
  });

  test('checks are limited per workspace, and per host name across all workspaces', async () => {
    process.env.PARITY_MANAGED_CHECKS_PER_ORG_PER_HOUR = '3';
    const admin = await proAdmin();
    await connectProbeExecutor(KEYS);
    const many = [];
    for (let i = 0; i < 4; i++) many.push(await challenge(admin, `https://h${i}.acme-shop.com`, 'http'));
    for (const d of many.slice(0, 3)) expect((await check(admin, d.id)).status).toBe(202);
    expect((await check(admin, many[3].id)).status).toBe(429);

    // Many accounts, one victim host: the host's own limit holds across them.
    process.env.PARITY_MANAGED_CHECKS_PER_ORG_PER_HOUR = '60';
    process.env.PARITY_MANAGED_CHECKS_PER_HOST_PER_HOUR = '4';
    standInWeb().addresses.set('victim.example.org', ['93.184.216.34']);
    await executorRound(KEYS);
    standInWeb().requests.length = 0;
    let allowed = 0;
    for (let i = 0; i < 7; i++) {
      const other = await proAdmin();
      const d = await challenge(other, 'https://victim.example.org', 'http');
      const res = await check(other, d.id);
      if (res.status === 202) allowed++;
      else expect(res.status).toBe(429);
    }
    expect(allowed).toBe(4);
    await executorRound(KEYS);
    await executorRound(KEYS);
    expect(standInWeb().requests.filter((r) => r.url.startsWith('https://victim.example.org/')).length).toBe(4);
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
