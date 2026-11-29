/**
 * Shared-platform host names, token binding and the verification probe
 * (MANAGED_EXECUTION.md §5.1), through the real route handlers.
 *
 * The owner's rules these tests hold the code to (28 November 2026):
 *   - exact-origin HTTPS token verification for shared-platform host names,
 *     with a short-lived authorisation; DNS is not mandatory;
 *   - tokens bound to the requesting organisation, exact origin and expiry;
 *     never a sibling deployment, never a parent domain;
 *   - destination verification is the executor's job: the control plane sends
 *     no request to a customer's host (see also managed-boundary.test.ts).
 * And of 29 November 2026: the short-lived authorisation is eight hours, and
 * a verification is never charged for.
 *
 * The executor in this file is the stand-in of managed-helpers.ts, which
 * carries out probes against an in-memory table: what is tested here is the
 * control plane. The crate implements the probe too (`probe.rs`); the real
 * binary carries probes out in managed-e2e.test.ts, and the bytes the two
 * sides exchange are pinned in managed-wire.test.ts.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { localDnsZone } from '../src/server/adapters/dns/index.ts';
import { runCron } from '../src/server/cron.ts';
import { sha256Hex } from '../src/server/crypto.ts';
import { exec, query } from '../src/server/db.ts';
import { issueChallenge, tokenIsBoundTo } from '../src/server/managed/challenge.ts';
import { outcomeOfProbeResult, sweepProbes } from '../src/server/managed/probe-dispatch.ts';
import { applyOutcome, expectationOf, recheckDueDestinations, requireVerifiedDestination } from '../src/server/managed/verification.ts';
import { EXECUTOR_PATH, PROBE_FAILURES, fromUtf8, openEnvelope, signEnvelope, unb64, utf8, type Envelope, type ProbeFailure, type WireProbe } from '../src/server/managed/wire.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';
import { heldOpen, periodOf, spentInPeriod, verifyOpenReservations } from '../src/server/usage-ledger.ts';
import { actor, auditActions, call, createProject, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import {
  EXECUTOR_ID,
  PUBLIC_ADDRESS,
  challenge,
  check,
  connectProbeExecutor,
  destinationOf,
  destinationsPath,
  enableManaged,
  executorPost,
  executorRound,
  httpCheck,
  newKeys,
  openJob,
  openProbe,
  poll,
  pollProbes,
  postProbeResultMessage,
  postResultMessage,
  probeResultMessage,
  probeRows,
  runProbe,
  serveToken,
  standInWeb,
  verified,
  verifiedByHttp,
} from './managed-helpers.ts';

const KEYS = newKeys();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PREVIEW = 'https://a-git-branch-team.vercel.app';
const SIBLING = 'https://b-git-branch-team.vercel.app';
const CUSTOM = 'https://api.acme-shop.com';
const PLAN = { config: 'version: 1\n', files: {} };
const MATCHED = { answered: true, matched: true, address: PUBLIC_ADDRESS, failure: 'none' as const };

beforeEach(async () => {
  await resetDb();
  enableManaged(KEYS);
});
afterAll(shutdown);

async function proAdmin(): Promise<Actor> {
  const admin = await actor();
  await setPlan(admin.orgId, 'pro');
  return admin;
}

const rowOf = async (id: string): Promise<any> => (await query('SELECT * FROM parity.managed_destinations WHERE id = $1', [id]))[0];
const origin = (host: string, port = 443): { scheme: 'https'; host: string; port: number } => ({ scheme: 'https', host, port });
const admit = (who: Actor, project: any, baseline: string, candidate = baseline): Promise<any> =>
  call('POST', `/api/orgs/${who.orgId}/managed/runs`, { cookie: who.cookie, body: { project: project.id, baseline, candidate, plan: PLAN, max_duration_s: 5 } });

/** A check accepted and handed to the stand-in executor, which has not answered yet. */
async function dispatchedProbe(who: Actor, destination: any): Promise<{ probe: WireProbe; envelope: Envelope }> {
  await connectProbeExecutor(KEYS);
  const accepted = await check(who, destination.id);
  if (accepted.status !== 202) throw new Error(`check not accepted: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  const res = await pollProbes(KEYS);
  if (res.status !== 200 || res.body.probes.length !== 1) throw new Error(`probe not handed out: ${res.status} ${JSON.stringify(res.body)}`);
  const envelope = res.body.probes[0] as Envelope;
  return { probe: openProbe(KEYS, envelope), envelope };
}

// ---- shared-platform host names -----------------------------------------------------------------

describe('a host name on a shared platform', () => {
  test('is verified by the HTTPS token for its exact origin, without DNS, for hours and not days', async () => {
    const admin = await proAdmin();
    for (const url of [PREVIEW, 'https://acme-api-staging.herokuapp.com']) {
      const d = await challenge(admin, url, 'http');
      expect(d, url).toMatchObject({ origin: url, methods_allowed: ['dns', 'http'], http_refusal: null, shared_platform: true, status: 'pending' });
      expect(d.challenge.http.url).toBe(`${url}/.well-known/parity-challenge/${d.challenge.http.url.split('/').pop()}`);
      serveToken(d);
      const before = Date.now();
      const { accepted, destination } = await httpCheck(KEYS, admin, d.id);
      expect(accepted.status, url).toBe(202);
      expect(destination, url).toMatchObject({ status: 'verified', method: 'http', shared_platform: true });
      const until = Date.parse(destination.verified_until);
      expect(until).toBeGreaterThanOrEqual(before + 8 * HOUR);
      expect(until).toBeLessThanOrEqual(Date.now() + 8 * HOUR);
      const row = await rowOf(d.id);
      expect(row.verified_until - row.last_verified_at).toBe(8 * HOUR);
    }
    // No DNS question was asked by this application, and no TXT record exists anywhere.
    expect(localDnsZone().queries).toEqual([]);
    const audit = await query<{ metadata: any }>(`SELECT metadata FROM parity.audit_log WHERE action = 'managed.destination.verified'`);
    expect(audit.map((a) => a.metadata.shared_platform)).toEqual([true, true]);
  });

  test('authorises that origin for that organisation only: not a sibling deployment, not the platform, not a sub-domain, not another port, not another organisation', async () => {
    const a = await proAdmin();
    const b = await proAdmin();
    const projectA = await createProject(a);
    const projectB = await createProject(b);
    await verifiedByHttp(KEYS, a, PREVIEW);
    const now = Date.now();

    await expect(requireVerifiedDestination(a.orgId, origin('a-git-branch-team.vercel.app'), now)).resolves.toMatchObject({ status: 'verified' });
    expect((await admit(a, projectA, PREVIEW)).status).toBe(201);

    const near: [string, { scheme: 'https'; host: string; port: number }, string][] = [
      [SIBLING, origin('b-git-branch-team.vercel.app'), 'destination_not_verified'],
      ['https://a-git-branch-team-other.vercel.app', origin('a-git-branch-team-other.vercel.app'), 'destination_not_verified'],
      ['https://preview.a-git-branch-team.vercel.app', origin('preview.a-git-branch-team.vercel.app'), 'destination_not_verified'],
      [`${PREVIEW}:8443`, origin('a-git-branch-team.vercel.app', 8443), 'destination_not_verified'],
      ['https://a-git-branch-team.vercel.app.evil.example.org', origin('a-git-branch-team.vercel.app.evil.example.org'), 'destination_not_verified'],
      // The platform's own name is not a host anyone can verify at all.
      ['https://vercel.app', origin('vercel.app'), 'destination_refused'],
    ];
    for (const [url, o, code] of near) {
      await expect(requireVerifiedDestination(a.orgId, o, now), url).rejects.toMatchObject({ status: 403, code });
      const res = await admit(a, projectA, url);
      expect(res.status, url).toBe(code === 'destination_refused' ? 400 : 403);
      expect(res.body.error.code, url).toBe(code === 'destination_refused' ? 'destination_refused' : code);
      // Nor as only one side of a run.
      expect((await admit(a, projectA, PREVIEW, url)).status, url).not.toBe(201);
    }
    // The same origin, another organisation: nothing of A's verification is B's.
    await expect(requireVerifiedDestination(b.orgId, origin('a-git-branch-team.vercel.app'), now)).rejects.toMatchObject({ status: 403, code: 'destination_not_verified' });
    expect((await admit(b, projectB, PREVIEW)).body.error.code).toBe('destination_not_verified');
    expect(await query(`SELECT id FROM parity.managed_runs WHERE org_id = $1`, [b.orgId])).toEqual([]);
  });

  test('authorises nothing after its expiry: at admission, at hand-out, and in the job the executor enforces', async () => {
    const admin = await proAdmin();
    const project = await createProject(admin);
    const d = await verifiedByHttp(KEYS, admin, PREVIEW);
    const last = (await rowOf(d.id)).last_verified_at as number;
    const o = origin('a-git-branch-team.vercel.app');
    await expect(requireVerifiedDestination(admin.orgId, o, last + 8 * HOUR - 1000)).resolves.toBeTruthy();
    await expect(requireVerifiedDestination(admin.orgId, o, last + 8 * HOUR)).rejects.toMatchObject({ status: 403, code: 'destination_expired' });
    await expect(requireVerifiedDestination(admin.orgId, o, last + 30 * DAY)).rejects.toMatchObject({ code: 'destination_expired' });

    // The signed job carries the moment the authorisation ends; the executor refuses requests from then on.
    const run = await admit(admin, project, PREVIEW);
    expect(run.status).toBe(201);
    const handed = await poll(KEYS);
    const job = openJob(KEYS, handed.body.jobs[0]);
    expect(job.destinations).toEqual([{ scheme: 'https', host: 'a-git-branch-team.vercel.app', port: 443, verified_until: Math.floor((last + 8 * HOUR) / 1000), method: 'http' }]);

    // Seven hours and fifty-nine minutes later a run is still admitted; two minutes after that it is not.
    await exec('UPDATE parity.managed_destinations SET last_verified_at = $2, verified_until = $3 WHERE id = $1', [d.id, Date.now() - 8 * HOUR + 60_000, Date.now() + 60_000]);
    const late = await admit(admin, project, PREVIEW);
    expect(late.status).toBe(201);
    await exec('UPDATE parity.managed_destinations SET last_verified_at = $2, verified_until = $3 WHERE id = $1', [d.id, Date.now() - 8 * HOUR - 60_000, Date.now() - 60_000]);
    expect((await admit(admin, project, PREVIEW)).body.error).toMatchObject({ code: 'destination_expired', origin: PREVIEW });
    expect((await destinationOf(admin, d.id)).status).toBe('expired');
    // The run admitted a moment before the expiry is stopped at hand-out: nothing is signed for an expired origin.
    const after = await poll(KEYS);
    expect(after.status).toBe(204);
    expect((await query<{ status: string; failure_reason: string }>('SELECT status, failure_reason FROM parity.managed_runs WHERE id = $1', [late.body.run.id]))[0]).toMatchObject({ status: 'refused', failure_reason: expect.stringMatching(/expired/) });
  });

  test('the short period holds whatever the row says, and is configuration', async () => {
    const admin = await proAdmin();
    const d = await verifiedByHttp(KEYS, admin, PREVIEW);
    const last = (await rowOf(d.id)).last_verified_at as number;
    // A row that promises thirty days (a bug, an older build, a hand edit) is still honoured for hours only.
    await exec('UPDATE parity.managed_destinations SET verified_until = $2 WHERE id = $1', [d.id, last + 30 * DAY]);
    const o = origin('a-git-branch-team.vercel.app');
    await expect(requireVerifiedDestination(admin.orgId, o, last + 8 * HOUR + 1)).rejects.toMatchObject({ code: 'destination_expired' });
    expect(Date.parse((await destinationOf(admin, d.id)).verified_until)).toBe(last + 8 * HOUR);

    process.env.PARITY_MANAGED_SHARED_VERIFICATION_HOURS = '2';
    await expect(requireVerifiedDestination(admin.orgId, o, last + 2 * HOUR - 1000)).resolves.toBeTruthy();
    await expect(requireVerifiedDestination(admin.orgId, o, last + 2 * HOUR + 1)).rejects.toMatchObject({ code: 'destination_expired' });
    expect((await call('GET', destinationsPath(admin), { cookie: admin.cookie })).body.shared_platform_verification_hours).toBe(2);
    // It cannot be configured into days: the setting is capped at a week and floored at an hour.
    process.env.PARITY_MANAGED_SHARED_VERIFICATION_HOURS = '100000';
    await expect(requireVerifiedDestination(admin.orgId, o, last + 168 * HOUR + 1)).rejects.toMatchObject({ code: 'destination_expired' });
    process.env.PARITY_MANAGED_SHARED_VERIFICATION_HOURS = '0';
    await expect(requireVerifiedDestination(admin.orgId, o, last + HOUR + 1)).rejects.toMatchObject({ code: 'destination_expired' });
    // A custom domain keeps the long period.
    delete process.env.PARITY_MANAGED_SHARED_VERIFICATION_HOURS;
    const custom = await verifiedByHttp(KEYS, admin, CUSTOM);
    expect(custom.shared_platform).toBe(false);
    expect(Date.parse(custom.verified_until)).toBeGreaterThan(Date.now() + 29 * DAY);
  });

  test('is never re-verified automatically: the periodic job neither checks nor extends it, and nothing but a person\'s request does', async () => {
    const admin = await proAdmin();
    const d = await verifiedByHttp(KEYS, admin, PREVIEW);
    const custom = await verifiedByHttp(KEYS, admin, CUSTOM);
    // Both long overdue for a re-check by the job's own rule, and both "promising" a long time.
    const old = Date.now() - 9 * DAY;
    await exec('UPDATE parity.managed_destinations SET last_checked_at = $1, last_verified_at = $2, verified_until = $3', [old, Date.now() - HOUR, Date.now() + 20 * DAY]);
    await connectProbeExecutor(KEYS);
    standInWeb().requests.length = 0;

    setInternalTokenForTests('cron-token');
    const cron = await runCron(new Request('http://localhost/api/internal/cron', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    // The custom domain got a probe; the shared-platform name got nothing.
    expect(cron.managed).toMatchObject({ probes_queued: 1, destinations_rechecked: 0 });
    const probes = await probeRows();
    expect(probes.filter((p) => p.status === 'queued').map((p) => [p.destination_id, p.requested_by])).toEqual([[custom.id, null]]);
    await executorRound(KEYS);
    expect(standInWeb().requests.map((r) => r.url)).toEqual([custom.challenge.http.url]);
    expect((await rowOf(custom.id)).verified_until).toBeGreaterThan(Date.now() + 29 * DAY);
    // The preview deployment: not extended. Its stored promise was cut to what is honoured.
    const row = await rowOf(d.id);
    expect(row.verified_until).toBe(row.last_verified_at + 8 * HOUR);
    expect(row.last_checked_at).toBe(old);
    expect((await recheckDueDestinations()).probes_queued).toBe(0);

    // Even a "verified" outcome that reaches the row without a person behind it does not extend it.
    const before = await rowOf(d.id);
    const applied = await applyOutcome(expectationOf(before), { outcome: 'verified' }, { kind: 'system' }, Date.now());
    expect(applied!.outcome).toMatchObject({ outcome: 'unavailable', code: 'explicit_only' });
    expect((await rowOf(d.id)).verified_until).toBe(before.verified_until);

    // A person asks again: that, and only that, renews it, for the same short period from now.
    const again = await httpCheck(KEYS, admin, d.id);
    expect(again.accepted.status).toBe(202);
    const renewed = await rowOf(d.id);
    expect(renewed.verified_until - renewed.last_verified_at).toBe(8 * HOUR);
    expect(renewed.last_verified_at).toBeGreaterThan(before.last_verified_at);
    expect((await auditActions(admin.orgId)).filter((a) => a === 'managed.destination.rechecked')).toHaveLength(2);
  });

  test('its token renews the authorisation only until the token\'s own expiry; after that a new challenge is needed', async () => {
    const admin = await proAdmin();
    const d = await verifiedByHttp(KEYS, admin, PREVIEW);
    // The token ran out (7 days), the authorisation has lapsed: the old token, still published, renews nothing.
    await exec('UPDATE parity.managed_destinations SET challenge_expires_at = $2, last_verified_at = $3, verified_until = $3 WHERE id = $1', [d.id, Date.now() - 1000, Date.now() - 9 * HOUR]);
    const res = await check(admin, d.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('challenge_expired');
    expect(await executorRound(KEYS)).toEqual([]);
    const fresh = await challenge(admin, PREVIEW, 'http');
    expect(fresh).toMatchObject({ id: d.id, status: 'pending' });
    expect(fresh.challenge.http.body).not.toBe(d.challenge.http.body);
    expect(fresh.challenge.http.url).not.toBe(d.challenge.http.url);
    // The old file is still what the deployment serves, at the old URL: it verifies nothing.
    expect((await httpCheck(KEYS, admin, d.id)).destination.status).toBe('pending');
    serveToken(fresh);
    expect((await httpCheck(KEYS, admin, d.id)).destination.status).toBe('verified');
  });

  test('the DNS method is still accepted there, and gets the same short period', async () => {
    const admin = await proAdmin();
    const d = await verified(admin, 'https://acme-docs.pages.dev');
    expect(d).toMatchObject({ method: 'dns', shared_platform: true, status: 'verified' });
    const row = await rowOf(d.id);
    expect(row.verified_until - row.last_verified_at).toBe(8 * HOUR);
  });
});

// ---- the token's binding ------------------------------------------------------------------------

describe('a token is bound to the organisation, the exact origin, the challenge and the expiry', () => {
  test('the binding itself: any other organisation, origin, challenge or expiry is another token', () => {
    const binding = { orgId: 'org_a', origin: origin('a-git-branch-team.vercel.app'), expiresAt: 1_800_000_000_000 };
    const { challengeId, token } = issueChallenge(binding);
    expect(token).toMatch(/^pc1_[0-9a-f]{32}_[0-9a-f]{64}$/);
    const own = { ...binding, challengeId };
    expect(tokenIsBoundTo(token, own)).toBe(true);
    const others = [
      { ...own, orgId: 'org_b' },
      { ...own, origin: origin('b-git-branch-team.vercel.app') },
      { ...own, origin: origin('vercel.app') },
      { ...own, origin: origin('x.a-git-branch-team.vercel.app') },
      { ...own, origin: origin('a-git-branch-team.vercel.app', 8443) },
      { ...own, origin: { ...own.origin, scheme: 'http' as const } },
      { ...own, challengeId: '0'.repeat(32) },
      { ...own, expiresAt: own.expiresAt + 1 },
      { ...own, expiresAt: own.expiresAt + 30 * DAY },
    ];
    for (const other of others) expect(tokenIsBoundTo(token, other), JSON.stringify(other)).toBe(false);
    // Not a token, a token of the old unbound kind, a token with one digit changed.
    for (const bad of ['', 'pc_' + 'a'.repeat(64), token.slice(0, -1) + (token.endsWith('0') ? '1' : '0'), token.replace('pc1_', 'pc2_'), `${token}\n`]) expect(tokenIsBoundTo(bad, own), bad).toBe(false);
    // Two challenges for the same binding are two tokens.
    expect(issueChallenge(binding).token).not.toBe(token);
  });

  test('a token outlives a rotation of the data key it was derived from, and is worthless under an unrelated key', () => {
    const binding = { orgId: 'org_a', origin: origin('api.acme-shop.com'), expiresAt: 1_800_000_000_000 };
    const { challengeId, token } = issueChallenge(binding);
    const old = process.env.PARITY_DATA_KEY!;
    process.env.PARITY_DATA_KEY = Buffer.alloc(32, 9).toString('base64');
    process.env.PARITY_DATA_KEY_ID = 'k2';
    expect(tokenIsBoundTo(token, { ...binding, challengeId })).toBe(false);
    process.env.PARITY_DATA_KEYS_PREVIOUS = `k1:${old}`;
    expect(tokenIsBoundTo(token, { ...binding, challengeId })).toBe(true);
  });

  test('one organisation\'s token cannot verify another organisation\'s destination, even for the same origin and even if the host serves it', async () => {
    const a = await proAdmin();
    const b = await proAdmin();
    const da = await challenge(a, PREVIEW, 'http');
    const db = await challenge(b, PREVIEW, 'http');
    expect(db.challenge.http.body).not.toBe(da.challenge.http.body);
    expect(db.challenge.http.url).not.toBe(da.challenge.http.url);
    // The deployment serves A's token at A's URL, and (an attempt) A's token at B's URL too.
    serveToken(da);
    standInWeb().responses.set(db.challenge.http.url, { status: 200, body: da.challenge.http.body });
    expect((await httpCheck(KEYS, b, db.id)).destination).toMatchObject({ status: 'pending', last_check: { outcome: 'mismatch' } });
    expect((await probeRows()).at(-1)).toMatchObject({ org_id: b.orgId, outcome: 'mismatch', outcome_code: 'token_mismatch' });

    // Now the stored token itself is A's (a copied row, a bug, a hand edit): the host serves exactly what B's row holds,
    // and it still verifies nothing, because A's token was not issued for B.
    await exec('UPDATE parity.managed_destinations SET token = $2 WHERE id = $1', [db.id, da.challenge.http.body]);
    const sentBefore = standInWeb().requests.length;
    const res = await check(b, db.id);
    expect(res.status).toBe(200);
    expect(res.body.check).toMatchObject({ outcome: 'mismatch', code: 'token_binding' });
    expect(res.body.destination.status).toBe('pending');
    // Settled without asking the executor for anything.
    expect(await executorRound(KEYS)).toEqual([]);
    expect(standInWeb().requests.length).toBe(sentBefore);
    await expect(requireVerifiedDestination(b.orgId, origin('a-git-branch-team.vercel.app'), Date.now())).rejects.toMatchObject({ code: 'destination_not_verified' });
    // A's own verification is untouched by any of it.
    expect((await httpCheck(KEYS, a, da.id)).destination.status).toBe('verified');
  });

  test('a token cannot verify another origin of the same organisation (a sibling deployment), nor another challenge for the same origin', async () => {
    const admin = await proAdmin();
    const a = await challenge(admin, PREVIEW, 'http');
    const sibling = await challenge(admin, SIBLING, 'http');
    await exec('UPDATE parity.managed_destinations SET token = $2 WHERE id = $1', [sibling.id, a.challenge.http.body]);
    serveToken({ ...sibling, challenge: { http: { url: sibling.challenge.http.url, body: a.challenge.http.body } } });
    await connectProbeExecutor(KEYS);
    expect((await check(admin, sibling.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'token_binding' });
    expect((await rowOf(sibling.id)).status).toBe('pending');

    // The same origin, a new challenge: the earlier challenge's token is not this challenge's token.
    const custom = await challenge(admin, CUSTOM, 'http');
    const oldToken = custom.challenge.http.body as string;
    await exec('UPDATE parity.managed_destinations SET challenge_expires_at = $2 WHERE id = $1', [custom.id, Date.now() - 1]);
    const reissued = await challenge(admin, CUSTOM, 'http');
    expect(reissued.challenge.http.url).not.toBe(custom.challenge.http.url);
    await exec('UPDATE parity.managed_destinations SET token = $2 WHERE id = $1', [custom.id, oldToken]);
    serveToken({ ...reissued, challenge: { http: { url: reissued.challenge.http.url, body: oldToken } } });
    expect((await check(admin, custom.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'token_binding' });
    // The DNS method checks the same binding before it asks the resolver anything.
    const dns = await challenge(admin, 'https://dns.acme-shop.com', 'dns');
    await exec('UPDATE parity.managed_destinations SET token = $2 WHERE id = $1', [dns.id, oldToken]);
    localDnsZone().queries.length = 0;
    expect((await check(admin, dns.id)).body.check).toMatchObject({ outcome: 'mismatch', code: 'token_binding' });
    expect(localDnsZone().queries).toEqual([]);
  });

  test('the expiry is part of the token: moving it does not buy time, and the binding is checked again when the result arrives', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, PREVIEW, 'http');
    serveToken(d);
    // In good standing when the probe is asked for and handed out…
    const { probe } = await dispatchedProbe(admin, d);
    // …and the row's expiry is moved before the answer comes back.
    await exec('UPDATE parity.managed_destinations SET challenge_expires_at = challenge_expires_at + $2 WHERE id = $1', [d.id, 30 * DAY]);
    const ack = await postProbeResultMessage(KEYS, probeResultMessage(probe, runProbe(probe)));
    expect(ack.body).toEqual({ accepted: true, duplicate: false });
    expect(await rowOf(d.id)).toMatchObject({ status: 'pending', verified_until: null, last_check_outcome: 'mismatch' });
    expect((await probeRows())[0]).toMatchObject({ matched: true, outcome: 'mismatch', outcome_code: 'token_binding' });
    // A verified row whose binding no longer holds is revoked by its next check, not renewed.
    const v = await verifiedByHttp(KEYS, admin, CUSTOM);
    await exec('UPDATE parity.managed_destinations SET challenge_expires_at = challenge_expires_at + 1 WHERE id = $1', [v.id]);
    const res = await check(admin, v.id);
    expect(res.body.check).toMatchObject({ outcome: 'mismatch', code: 'token_binding' });
    expect(res.body.destination.status).toBe('revoked');
  });
});

// ---- the probe ----------------------------------------------------------------------------------

describe('the verification probe', () => {
  test('is signed at hand-out under its own context, names the organisation, exact origin and challenge, and carries no credential and no token', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, `${CUSTOM}:8443`, 'http');
    const before = Math.floor(Date.now() / 1000);
    const { probe, envelope } = await dispatchedProbe(admin, d);
    expect(Object.keys(probe)).toEqual(['version', 'probe_id', 'tenant_id', 'executor_id', 'issued_at', 'expires_at', 'nonce', 'origin', 'challenge_id', 'expected_body_sha256', 'timeout_ms', 'max_body_bytes']);
    expect(probe).toMatchObject({
      version: 1,
      tenant_id: admin.orgId,
      executor_id: EXECUTOR_ID,
      origin: { scheme: 'https', host: 'api.acme-shop.com', port: 8443 },
      challenge_id: d.challenge.http.url.split('/').pop(),
      expected_body_sha256: sha256Hex(d.challenge.http.body),
      timeout_ms: 5000,
      max_body_bytes: 1024,
    });
    expect(probe.issued_at).toBeGreaterThanOrEqual(before);
    expect(probe.expires_at - probe.issued_at).toBe(60);
    // The token is not in the probe, in any form but its digest; nor is a URL, a path, a header or a credential.
    const text = fromUtf8(unb64(envelope.payload)!);
    expect(text).not.toContain(d.challenge.http.body);
    expect(text).not.toMatch(/credential|authorization|cookie|header|path|url/i);
    // A probe is not a job and not a cancellation: the same bytes do not verify under another context.
    expect(openEnvelope('job', envelope, [KEYS.dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    expect(openEnvelope('cancel', envelope, [KEYS.dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    expect(openEnvelope('probe', envelope, [KEYS.executorPublic])).toEqual({ ok: false, code: 'unknown_key' });
    expect((await probeRows())[0]).toMatchObject({ status: 'dispatched', org_id: admin.orgId, host: 'api.acme-shop.com', port: 8443, requested_by: admin.userId });
  });

  test('is handed only to an executor that says it carries out probes, once, and never while the kill switch is on', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, CUSTOM, 'http');
    await connectProbeExecutor(KEYS);
    expect((await check(admin, d.id)).status).toBe(202);
    // A poll that names no capability (an executor that predates probes): nothing, and no `probes` key at all.
    const plain = await poll(KEYS);
    expect(plain.status).toBe(204);
    expect((await probeRows())[0].status).toBe('queued');
    // The environment switch and the stored one both stop probes as they stop jobs.
    process.env.PARITY_MANAGED_DISPATCH_PAUSED = '1';
    expect((await pollProbes(KEYS)).status).toBe(204);
    delete process.env.PARITY_MANAGED_DISPATCH_PAUSED;
    const handed = await pollProbes(KEYS);
    expect(handed.status).toBe(200);
    expect(handed.body).toMatchObject({ jobs: [], cancels: [], probes: [expect.any(Object)] });
    // Once.
    expect((await pollProbes(KEYS)).status).toBe(204);
    // An impostor's poll claiming the capability gets nothing and registers nothing.
    const other = newKeys();
    expect((await pollProbes(KEYS, { seed: other.executorSeed })).status).toBe(401);
  });

  test('with only an executor that names no probe capability connected, the HTTP method verifies nothing: 503, nothing stored, nothing counted', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, PREVIEW, 'http');
    serveToken(d);
    // No executor at all.
    let res = await check(admin, d.id);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('verification_probe_unavailable');
    // An executor polling exactly as the crate does today.
    expect((await poll(KEYS)).status).toBe(204);
    res = await check(admin, d.id);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('verification_probe_unavailable');
    // One that did say so, but has not been heard from for too long.
    await connectProbeExecutor(KEYS);
    await exec('UPDATE parity.managed_executors SET last_poll_at = $1', [Date.now() - 10 * 60 * 1000]);
    expect((await check(admin, d.id)).status).toBe(503);
    expect(await probeRows()).toEqual([]);
    expect(await query('SELECT * FROM parity.managed_check_counters')).toEqual([]);
    expect(standInWeb().requests).toEqual([]);
    expect((await rowOf(d.id)).status).toBe('pending');
    // Without the executor's keys configured the answer says so instead.
    delete process.env.PARITY_MANAGED_EXECUTOR_ID;
    expect((await check(admin, d.id)).body.error.code).toBe('managed_execution_unconfigured');
  });

  test('a result must be signed twice by the executor, under the probe-result context', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, CUSTOM, 'http');
    serveToken(d);
    const { probe } = await dispatchedProbe(admin, d);
    const message = probeResultMessage(probe, MATCHED);
    const impostor = newKeys();
    // The envelope signed by someone else; the request signed by someone else; the dispatch key; no signature.
    expect((await postProbeResultMessage(KEYS, message, { envelopeSeed: impostor.executorSeed })).status).toBe(401);
    expect((await postProbeResultMessage(KEYS, message, { seed: impostor.executorSeed })).status).toBe(401);
    expect((await postProbeResultMessage(KEYS, message, { envelopeSeed: KEYS.dispatchSeed })).status).toBe(401);
    expect((await postProbeResultMessage(KEYS, message, { headers: { 'x-parity-signature': null } })).status).toBe(401);
    // Signed by the executor, but as a run's result or a request: not a probe result.
    for (const context of ['result', 'request', 'probe', 'job'] as const) {
      const wrong = await postProbeResultMessage(KEYS, message, { context });
      expect(wrong.status, context).toBe(401);
      expect(wrong.body.error.code, context).toBe('result_signature_invalid');
    }
    // A probe result delivered to the run-results endpoint is not a result there either.
    const envelope = signEnvelope('probe_result', utf8(JSON.stringify(message)), KEYS.executorSeed);
    expect((await executorPost(KEYS, EXECUTOR_PATH.results, JSON.stringify(envelope))).status).toBe(401);
    expect((await postResultMessage(KEYS, message)).status).toBe(400);
    // A request signed for another path.
    expect((await postProbeResultMessage(KEYS, message, { signedPath: EXECUTOR_PATH.results })).status).toBe(401);
    expect((await rowOf(d.id)).status).toBe('pending');
    expect((await postProbeResultMessage(KEYS, message)).body).toEqual({ accepted: true, duplicate: false });
    expect((await rowOf(d.id)).status).toBe('verified');
  });

  test('a result carries four facts and nothing else: one with a status, a header or a body in it is refused whole', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, CUSTOM, 'http');
    serveToken(d);
    const { probe } = await dispatchedProbe(admin, d);
    const extras: Record<string, unknown>[] = [
      { body: d.challenge.http.body },
      { http_status: 200 },
      { headers: { server: 'nginx' } },
      { detail: 'connected to 10.0.0.5' },
      { report: {} },
      { origin: { ...probe.origin, path: '/admin' } },
      { failure: 'something_else' },
      { address: 5 },
      { matched: 'true' },
      { version: 2 },
      { kind: 'result' },
    ];
    for (const extra of extras) {
      const res = await postProbeResultMessage(KEYS, probeResultMessage(probe, MATCHED, extra));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain('10.0.0.5');
    }
    expect(await rowOf(d.id)).toMatchObject({ status: 'pending', last_checked_at: null });
    expect((await probeRows())[0]).toMatchObject({ status: 'dispatched', result_received_at: null });
    // What is stored of a valid one is exactly those four facts.
    await postProbeResultMessage(KEYS, probeResultMessage(probe, MATCHED));
    expect((await probeRows())[0]).toMatchObject({ status: 'completed', answered: true, matched: true, address: PUBLIC_ADDRESS, failure: 'none', outcome: 'verified' });
  });

  test('a result is matched to exactly one probe: another organisation, nonce, origin or challenge changes nothing', async () => {
    const a = await proAdmin();
    const b = await proAdmin();
    const da = await challenge(a, PREVIEW, 'http');
    const db = await challenge(b, SIBLING, 'http');
    serveToken(da);
    const { probe: pa } = await dispatchedProbe(a, da);
    const { probe: pb } = await dispatchedProbe(b, db);

    const forged: Record<string, unknown>[] = [
      // B's probe answered "matched" under A's organisation, and the other way round.
      { tenant_id: b.orgId },
      { nonce: pb.nonce },
      { nonce: 'f'.repeat(32) },
      { origin: pb.origin },
      { origin: { ...pa.origin, port: 8443 } },
      { origin: { ...pa.origin, host: 'vercel.app' } },
      { challenge_id: pb.challenge_id },
      { executor_id: 'exec-other' },
      { probe_id: 'prb_unknown' },
    ];
    for (const overrides of forged) {
      const res = await postProbeResultMessage(KEYS, probeResultMessage(pa, MATCHED, overrides));
      expect(res.status, JSON.stringify(overrides)).toBe(200);
      expect(res.body.accepted, JSON.stringify(overrides)).toBe(false);
    }
    // A's true answer presented for B's probe: B's destination is not A's.
    expect((await postProbeResultMessage(KEYS, { ...probeResultMessage(pa, MATCHED), probe_id: pb.probe_id })).body.accepted).toBe(false);
    expect((await rowOf(da.id)).status).toBe('pending');
    expect((await rowOf(db.id)).status).toBe('pending');
    expect(await auditActions(a.orgId)).toContain('managed.destination.probe_result_ignored');
    // The real results still land where they belong: A is verified, B (which serves nothing) is not.
    expect((await postProbeResultMessage(KEYS, probeResultMessage(pa, runProbe(pa)))).body).toEqual({ accepted: true, duplicate: false });
    expect((await postProbeResultMessage(KEYS, probeResultMessage(pb, runProbe(pb)))).body).toEqual({ accepted: true, duplicate: false });
    expect((await rowOf(da.id)).status).toBe('verified');
    expect((await rowOf(db.id)).status).toBe('pending');
  });

  test('a result delivered twice, or five times at once, is applied once', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, CUSTOM, 'http');
    serveToken(d);
    const { probe } = await dispatchedProbe(admin, d);
    const message = probeResultMessage(probe, runProbe(probe));
    const acks = await Promise.all([1, 2, 3, 4, 5].map(() => postProbeResultMessage(KEYS, message)));
    expect(acks.every((a) => a.status === 200 && a.body.accepted === true)).toBe(true);
    expect(acks.filter((a) => a.body.duplicate === false)).toHaveLength(1);
    const first = await rowOf(d.id);
    expect((await postProbeResultMessage(KEYS, message)).body).toEqual({ accepted: true, duplicate: true });
    // A later, different "answer" for the same probe changes nothing either.
    expect((await postProbeResultMessage(KEYS, probeResultMessage(probe, { answered: true, matched: false, address: PUBLIC_ADDRESS, failure: 'token_mismatch' }))).body).toEqual({ accepted: true, duplicate: true });
    expect(await rowOf(d.id)).toEqual(first);
    expect(first.status).toBe('verified');
    expect((await auditActions(admin.orgId)).filter((a) => a === 'managed.destination.verified')).toHaveLength(1);
  });

  test('a "matched" that contradicts itself, or names an address that is not public, verifies nothing', async () => {
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_DENY_CIDRS = '34.120.0.0/16';
    const cases: [Record<string, unknown>, string][] = [
      [{ answered: false }, 'inconsistent_result'],
      [{ failure: 'token_mismatch' }, 'inconsistent_result'],
      [{ address: null }, 'inconsistent_result'],
      [{ address: '10.0.0.5' }, 'reported_address_not_public'],
      [{ address: '127.0.0.1' }, 'reported_address_not_public'],
      [{ address: '169.254.169.254' }, 'reported_address_not_public'],
      [{ address: '::1' }, 'reported_address_not_public'],
      [{ address: '::ffff:10.0.0.1' }, 'reported_address_not_public'],
      [{ address: 'fd00:ec2::254' }, 'reported_address_not_public'],
      [{ address: 'api.acme-shop.com' }, 'reported_address_not_public'],
      // The operator's own refused blocks count here too.
      [{ address: '34.120.9.9' }, 'reported_address_not_public'],
      [{ matched: false, failure: 'none' }, 'inconsistent_result'],
      [{ matched: false, failure: 'connect', answered: true }, 'inconsistent_result'],
      [{ matched: false, failure: 'http_status', answered: false }, 'inconsistent_result'],
    ];
    for (const [index, [overrides, code]] of cases.entries()) {
      const d = await challenge(admin, `https://h${index}.acme-shop.com`, 'http');
      const { probe } = await dispatchedProbe(admin, d);
      const res = await postProbeResultMessage(KEYS, probeResultMessage(probe, MATCHED, overrides));
      expect(res.body, JSON.stringify(overrides)).toEqual({ accepted: true, duplicate: false });
      expect(await rowOf(d.id), JSON.stringify(overrides)).toMatchObject({ status: 'pending', verified_until: null, last_check_outcome: 'unavailable' });
      expect((await probeRows()).at(-1).outcome_code, JSON.stringify(overrides)).toBe(code);
    }
    // Each is recorded for somebody to look at: a correct executor never sends one.
    expect((await auditActions(admin.orgId)).filter((a) => a === 'managed.destination.probe_anomaly')).toHaveLength(cases.length);
  });

  test('what each failure class means: a definite answer revokes a verification; one that proves nothing changes nothing', async () => {
    const probe = { host: 'api.acme-shop.com', port: 443, challenge_id: 'c'.repeat(32) };
    const of = (failure: ProbeFailure, answered: boolean): any => outcomeOfProbeResult({ answered, matched: false, address: answered ? PUBLIC_ADDRESS : null, failure }, probe, []);
    const definite: [ProbeFailure, boolean, string][] = [
      ['destination_refused', false, 'host_refused'],
      ['no_address', false, 'no_address'],
      ['address_not_public', false, 'address_not_public'],
      ['redirect', true, 'redirect'],
      ['http_status', true, 'http_status'],
      ['content_type', true, 'content_type'],
      ['body_too_large', true, 'token_mismatch'],
      ['token_mismatch', true, 'token_mismatch'],
    ];
    for (const [failure, answered, code] of definite) expect(of(failure, answered), failure).toMatchObject({ outcome: 'mismatch', code });
    const nothing: ProbeFailure[] = ['dns_unavailable', 'connect', 'tls', 'timeout', 'executor'];
    for (const failure of nothing) expect(of(failure, false), failure).toMatchObject({ outcome: 'unavailable' });
    // Every class the wire format names is one of the two, except `none`, which only goes with a match.
    expect([...definite.map(([f]) => f), ...nothing, 'none'].sort()).toEqual([...PROBE_FAILURES].sort());
    expect(outcomeOfProbeResult(MATCHED, probe, [])).toEqual({ outcome: 'verified' });
    expect(outcomeOfProbeResult(MATCHED, probe, ['not-a-cidr'])).toMatchObject({ outcome: 'unavailable', code: 'misconfigured' });
    // No message repeats anything of a response: there is nothing of one to repeat.
    for (const [failure, answered] of definite) expect(JSON.stringify(of(failure, answered))).not.toMatch(/93\.184/);

    // Through the routes, on a verified destination.
    const admin = await proAdmin();
    process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
    const d = await verifiedByHttp(KEYS, admin, CUSTOM);
    const until = (await rowOf(d.id)).verified_until;
    standInWeb().responses.set(d.challenge.http.url, 'unreachable');
    expect((await httpCheck(KEYS, admin, d.id)).destination).toMatchObject({ status: 'verified', last_check: { outcome: 'unavailable' } });
    expect((await rowOf(d.id)).verified_until).toBe(until);
    standInWeb().responses.delete(d.challenge.http.url);
    const gone = (await httpCheck(KEYS, admin, d.id)).destination;
    expect(gone).toMatchObject({ status: 'revoked', revoked_reason: expect.stringMatching(/Re-check failed/), challenge: null });
    // Putting the file back does not bring it back.
    serveToken(d);
    expect((await check(admin, d.id)).status).toBe(409);
  });

  test('an answer for a challenge that was replaced, or a destination that was revoked, counts for nothing', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, CUSTOM, 'http');
    serveToken(d);
    const { probe } = await dispatchedProbe(admin, d);
    // Revoked while the executor is out asking: the probe is closed with the destination.
    await call('DELETE', `${destinationsPath(admin)}/${d.id}`, { cookie: admin.cookie });
    expect((await probeRows())[0]).toMatchObject({ status: 'completed', outcome: 'discarded', outcome_code: 'destination_revoked', result_received_at: null });
    expect((await postProbeResultMessage(KEYS, probeResultMessage(probe, runProbe(probe)))).body).toEqual({ accepted: false, reason: 'probe_already_closed' });
    expect((await rowOf(d.id)).status).toBe('revoked');

    // Re-issued: the row is pending again, with another challenge. The earlier probe's "matched" is not about it.
    const fresh = await challenge(admin, CUSTOM, 'http');
    const again = await dispatchedProbe(admin, fresh);
    await exec('UPDATE parity.managed_destinations SET challenge_expires_at = $2 WHERE id = $1', [d.id, Date.now() - 1]);
    const third = await challenge(admin, CUSTOM, 'http');
    expect(third.challenge.http.url).not.toBe(fresh.challenge.http.url);
    expect((await probeRows()).at(-1)).toMatchObject({ status: 'completed', outcome: 'discarded', outcome_code: 'challenge_replaced' });
    expect((await postProbeResultMessage(KEYS, probeResultMessage(again.probe, MATCHED))).body).toEqual({ accepted: false, reason: 'probe_already_closed' });
    expect(await rowOf(d.id)).toMatchObject({ status: 'pending', verified_until: null, challenge_id: third.challenge.http.url.split('/').pop() });

    // A probe still queued when its destination is revoked is never handed out.
    const queuedFor = await check(admin, d.id);
    expect(queuedFor.status).toBe(202);
    await call('DELETE', `${destinationsPath(admin)}/${d.id}`, { cookie: admin.cookie });
    expect((await pollProbes(KEYS)).status).toBe(204);
    expect((await probeRows()).at(-1)).toMatchObject({ status: 'completed', outcome: 'discarded', handed_out_at: null });

    // And should a row change underneath a probe some other way, the answer is still not applied to it:
    // the challenge the probe was for must be the one the destination holds when the answer arrives.
    const other = await challenge(admin, 'https://other.acme-shop.com', 'http');
    const stale = await dispatchedProbe(admin, other);
    await exec(`UPDATE parity.managed_destinations SET challenge_id = $2 WHERE id = $1`, [other.id, 'f'.repeat(32)]);
    expect((await postProbeResultMessage(KEYS, probeResultMessage(stale.probe, MATCHED))).body).toEqual({ accepted: true, duplicate: false });
    expect((await probeRows()).at(-1)).toMatchObject({ status: 'completed', outcome: 'discarded', outcome_code: 'destination_changed' });
    expect((await rowOf(other.id)).status).toBe('pending');
  });

  test('a probe nobody collects or answers proves nothing and is closed by the periodic job, even with the gate shut', async () => {
    const admin = await proAdmin();
    const collected = await verifiedByHttp(KEYS, admin, CUSTOM);
    const waiting = await challenge(admin, PREVIEW, 'http');
    serveToken(waiting);
    process.env.PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR = '100';
    const until = (await rowOf(collected.id)).verified_until;
    const { probe } = await dispatchedProbe(admin, collected);
    expect((await check(admin, waiting.id)).status).toBe(202);
    expect(await sweepProbes()).toBe(0);

    await exec(`UPDATE parity.managed_probes SET lease_expires_at = $1 WHERE status = 'dispatched'`, [Date.now() - 1]);
    await exec(`UPDATE parity.managed_probes SET queue_expires_at = $1 WHERE status = 'queued'`, [Date.now() - 1]);
    delete process.env.PARITY_MANAGED_EXECUTION;
    setInternalTokenForTests('cron-token');
    const cron = await runCron(new Request('http://localhost/api/internal/cron', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    expect(cron.managed).toMatchObject({ probes_expired: 2, probes_queued: 0 });
    process.env.PARITY_MANAGED_EXECUTION = '1';
    const rows = await probeRows();
    expect(rows.filter((p) => p.status === 'expired').map((p) => p.outcome_code).sort()).toEqual(['no_result', 'not_collected']);
    // Neither extended nor revoked; the pending one is still pending.
    expect(await rowOf(collected.id)).toMatchObject({ status: 'verified', verified_until: until, last_check_outcome: 'unavailable' });
    expect(await rowOf(waiting.id)).toMatchObject({ status: 'pending', last_check_outcome: 'unavailable' });
    // The answer that comes after the lease is too late to count.
    expect((await postProbeResultMessage(KEYS, probeResultMessage(probe, MATCHED))).body).toEqual({ accepted: false, reason: 'probe_already_closed' });
    expect((await rowOf(collected.id)).verified_until).toBe(until);
    // And an expired queued probe is never handed out.
    expect((await pollProbes(KEYS)).status).toBe(204);
  });

  test('a probe the executor rejects (expired, replayed, an untrusted key) proves nothing', async () => {
    const admin = await proAdmin();
    const d = await challenge(admin, CUSTOM, 'http');
    const { envelope } = await dispatchedProbe(admin, d);
    const rejection = { kind: 'rejection', version: 1, executor_id: EXECUTOR_ID, code: 'expired', message: 'the probe expired', payload_sha256: sha256Hex(envelope.payload) };
    expect((await postResultMessage(KEYS, rejection)).body).toEqual({ accepted: true });
    expect((await probeRows())[0]).toMatchObject({ status: 'expired', outcome: 'unavailable', outcome_code: 'rejected' });
    expect(await rowOf(d.id)).toMatchObject({ status: 'pending', last_check_outcome: 'unavailable' });
  });

  test('the periodic job re-checks an HTTP-verified custom domain by probe, and only when an executor can carry one out', async () => {
    const admin = await proAdmin();
    const d = await verifiedByHttp(KEYS, admin, CUSTOM);
    const old = Date.now() - 8 * DAY;
    await exec('UPDATE parity.managed_destinations SET last_checked_at = $1, verified_until = $2', [old, old + 30 * DAY]);
    // Only an executor that names no capability: nothing is queued, nothing changes, and the row is not marked as checked.
    await exec(`UPDATE parity.managed_executors SET capabilities = '[]'::jsonb`);
    expect(await recheckDueDestinations()).toEqual({ checked: 0, extended: 0, revoked: 0, unavailable: 0, probes_queued: 0 });
    expect(await rowOf(d.id)).toMatchObject({ status: 'verified', last_checked_at: old });
    await connectProbeExecutor(KEYS);
    standInWeb().requests.length = 0;
    expect((await recheckDueDestinations()).probes_queued).toBe(1);
    // Not twice for the same destination while one is in flight.
    expect((await recheckDueDestinations()).probes_queued).toBe(0);
    expect(standInWeb().requests).toEqual([]);
    const [round] = await executorRound(KEYS);
    expect(round!.ack.body).toEqual({ accepted: true, duplicate: false });
    expect((await rowOf(d.id)).verified_until).toBeGreaterThan(Date.now() + 29 * DAY);
    const audit = await query<{ actor_user_id: string | null; metadata: any }>(`SELECT actor_user_id, metadata FROM parity.audit_log WHERE action = 'managed.destination.rechecked'`);
    expect(audit).toEqual([{ actor_user_id: null, metadata: expect.objectContaining({ by: 'periodic re-check' }) }]);
  });
});

// ---- a probe is never billed (owner, 29 November 2026) ---------------------------------------------------------

describe('destination ownership verification is never charged for', () => {
  const ledgerRows = (): Promise<any[]> => query('SELECT * FROM x1991.usage_ledger');
  const openReservations = (): Promise<any[]> => query('SELECT * FROM x1991.usage_open_reservations');

  test('a probe leaves the ledger untouched, whatever its outcome: no reservation, no hold, no entry, no spend', async () => {
    const admin = await proAdmin();
    await connectProbeExecutor(KEYS);

    // Verified.
    const matched = await challenge(admin, PREVIEW, 'http');
    serveToken(matched);
    expect((await httpCheck(KEYS, admin, matched.id)).destination.status).toBe('verified');
    // A definite failure: the wrong token is served.
    const wrong = await challenge(admin, SIBLING, 'http');
    standInWeb().addresses.set(wrong.host, [PUBLIC_ADDRESS]);
    standInWeb().responses.set(wrong.challenge.http.url, { status: 200, body: 'not the token' });
    expect((await httpCheck(KEYS, admin, wrong.id)).destination.status).toBe('pending');
    // Proves nothing: the host cannot be reached.
    const down = await challenge(admin, CUSTOM, 'http');
    standInWeb().addresses.set(down.host, [PUBLIC_ADDRESS]);
    standInWeb().responses.set(down.challenge.http.url, 'unreachable');
    expect((await httpCheck(KEYS, admin, down.id)).destination.status).toBe('pending');
    // Our failure: the executor answers `executor`.
    const ours = await challenge(admin, 'https://staging.acme-shop.com', 'http');
    const { probe } = await dispatchedProbe(admin, ours);
    expect((await postProbeResultMessage(KEYS, probeResultMessage(probe, { answered: false, matched: false, address: null, failure: 'executor' }))).body).toMatchObject({ accepted: true });
    // Rejected by the executor, and one nobody ever answers (closed by the sweep).
    const rejected = await challenge(admin, 'https://rejected.acme-shop.com', 'http');
    const handed = await dispatchedProbe(admin, rejected);
    await postResultMessage(KEYS, { kind: 'rejection', version: 1, executor_id: EXECUTOR_ID, code: 'expired', message: 'the probe has expired', payload_sha256: sha256Hex(handed.envelope.payload) });
    const lost = await challenge(admin, 'https://lost.acme-shop.com', 'http');
    await dispatchedProbe(admin, lost);
    expect(await sweepProbes(Date.now() + 10 * 60 * 1000)).toBe(1);
    // The DNS method costs nothing either.
    await verified(admin, 'https://dns.acme-shop.com');

    const probes = await probeRows();
    expect(probes.map((p) => p.outcome).sort()).toEqual(['mismatch', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'verified']);
    // Six probes, seven checks: and nothing in the ledger, for this workspace or any other.
    expect(await ledgerRows()).toEqual([]);
    expect(await openReservations()).toEqual([]);
    expect(await heldOpen(admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(admin.orgId, 'parity', periodOf(Date.now()))).toBe(0);
    const usage = await call('GET', `/api/orgs/${admin.orgId}/managed-usage`, { cookie: admin.cookie });
    expect(usage.status).toBe(200);
    expect(JSON.stringify(usage.body)).not.toMatch(/prb_/);
    expect(await verifyOpenReservations()).toEqual([]);
  });

  test('verification does not depend on a budget: with a spending limit of zero a destination is still verified, and a run is still refused', async () => {
    const admin = await proAdmin();
    const project = await createProject(admin);
    expect((await call('PUT', `/api/orgs/${admin.orgId}/managed-usage/limit`, { cookie: admin.cookie, body: { limit_micro_usd: 0 } })).status).toBe(200);
    const d = await verifiedByHttp(KEYS, admin, PREVIEW);
    expect(d.status).toBe('verified');
    const run = await admit(admin, project, PREVIEW);
    expect(run.status).toBe(402);
    expect(run.body.error.code).toBe('spending_limit_zero');
    // The limit change is the only thing the ledger knows about this workspace.
    expect((await ledgerRows()).map((row) => row.kind)).toEqual(['limit_change']);
  });

  test('the probe code cannot reach the ledger: neither module imports it', () => {
    for (const file of ['probes.ts', 'probe-dispatch.ts']) {
      const text = readFileSync(new URL(`../src/server/managed/${file}`, import.meta.url), 'utf8');
      const imports = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      expect(imports.some((name) => /usage-ledger|quotas|billing/.test(name)), file).toBe(false);
      expect(text, file).not.toMatch(/reserveUsage|settleUsage|releaseUsage/);
    }
  });

  test('a shared-platform authorisation is eight hours when nothing is configured', async () => {
    expect(process.env.PARITY_MANAGED_SHARED_VERIFICATION_HOURS).toBeUndefined();
    const admin = await proAdmin();
    expect((await call('GET', destinationsPath(admin), { cookie: admin.cookie })).body.shared_platform_verification_hours).toBe(8);
    const d = await verifiedByHttp(KEYS, admin, PREVIEW);
    const row = await rowOf(d.id);
    expect(row.verified_until - row.last_verified_at).toBe(8 * HOUR);
    // One second before the eight hours are up it authorises a run; at eight hours it does not.
    const o = origin('a-git-branch-team.vercel.app');
    await expect(requireVerifiedDestination(admin.orgId, o, row.last_verified_at + 8 * HOUR - 1000)).resolves.toBeTruthy();
    await expect(requireVerifiedDestination(admin.orgId, o, row.last_verified_at + 8 * HOUR)).rejects.toMatchObject({ code: 'destination_expired' });
  });
});
