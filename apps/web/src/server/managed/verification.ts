/**
 * Destination verification: a workspace proves it controls an origin before
 * any managed run may be sent to it (MANAGED_EXECUTION.md §5.1).
 *
 * OWNERSHIP SCOPE. A verification covers exactly one origin — `https`, one
 * host name, one port — for exactly one workspace, until it expires. Not
 * sub-domains, not the parent domain, not a sibling deployment on the same
 * platform, not another port, not another workspace (which must verify the
 * same origin itself, with its own token). Plain http is not a destination.
 *
 * THE TOKEN is bound to the organisation, the exact origin, the challenge and
 * the challenge's expiry (challenge.ts), and that binding is checked here
 * before a check starts and again before a verification is written.
 *
 * METHODS, both for every https origin:
 *   dns   a TXT record at `_parity-challenge.<host>` holding
 *         `parity-challenge=<token>`. Looked up by this application through a
 *         fixed public resolver (adapters/dns): the request goes to the
 *         resolver, never to the customer's host or to an address the
 *         customer's DNS names.
 *   http  `GET https://<host>[:port]/.well-known/parity-challenge/<id>` answers
 *         200, `text/plain`, with the token as its body. THE EXECUTOR makes
 *         that request, behind its egress guard, as a signed probe
 *         (probes.ts, probe-dispatch.ts). This application makes no request to
 *         a customer-controlled host, ever. The check is therefore not
 *         answered at once: it is accepted (202) and the verification changes
 *         when, and only when, a validly signed probe result arrives.
 *
 * HOW LONG IT LASTS.
 *   a name the customer's organisation registered   `verificationDays` (30)
 *       after its last successful check; the periodic job re-checks it and a
 *       successful re-check extends it.
 *   a SHARED-PLATFORM name (`*.vercel.app`, `*.herokuapp.com`, a tunnel, …)
 *       `sharedVerificationHours` (8: owner, 29 November 2026) after its last successful
 *       check, and NEVER extended automatically: the periodic job does not
 *       touch it; a person asks for the check again, and the token renews the
 *       authorisation only until the token's own expiry, after which a new
 *       challenge is needed. The platform can hand the name to someone else.
 *   The rule is applied when a run asks, not only when the row is written: a
 *   name that becomes a shared-platform name later is cut to the short period.
 *
 * A re-check that gets a DEFINITE negative answer revokes at once. One that
 * could not get an answer changes nothing.
 *
 * ABUSE BOUND. Checks are counted per destination, per workspace and per host
 * name across all workspaces, per hour, in the database, before a probe is
 * stored. One probe is one GET by the executor, and one probe is in flight
 * per destination, so the number of requests sent to a host nobody has
 * verified is bounded by those limits.
 *
 * Every state change is written to the audit log with who did it.
 */
import { z } from 'zod';
import type { ManagedDestinationCheck, ManagedDestinationDto, ManagedDestinationResponse, ManagedDestinationsResponse } from '../../lib/api-types.ts';
import type { AuthContext } from '../access.ts';
import { getDnsResolver } from '../adapters/dns/index.ts';
import { actorOf, recordAudit, type AuditInput } from '../audit.ts';
import { safeEqual } from '../crypto.ts';
import { exec, maybeOne, query, tx } from '../db.ts';
import { config } from '../env.ts';
import { HttpError, conflict, notFound } from '../errors.ts';
import { iso, isoOrNull, parse } from '../http.ts';
import { classifyAnswer, parseBlocks } from './address-policy.ts';
import { issueChallenge, tokenIsBoundTo } from './challenge.ts';
import { requireManaged } from './gate.ts';
import {
  CHALLENGE_DNS_PREFIX,
  OriginRefusal,
  assertSupportedScheme,
  checkHostName,
  dnsChallenge,
  httpChallengeUrl,
  methodPolicy,
  originUrl,
  parseOrigin,
  type HostPolicy,
  type MethodPolicy,
  type Origin,
  type Scheme,
  type VerificationMethod,
} from './hosts.ts';
import { discardOpenProbes, enqueueProbe, openProbe, probeExecutor, probeUnavailable, tokenDigest, type ProbeRow } from './probes.ts';
import { randomHex } from './wire.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface DestinationRow {
  id: string;
  org_id: string;
  scheme: Scheme;
  host: string;
  port: number;
  status: 'pending' | 'verified' | 'revoked';
  method: VerificationMethod;
  challenge_id: string;
  token: string;
  challenge_expires_at: number;
  verified_at: number | null;
  verified_until: number | null;
  verified_by: string | null;
  /** The last successful check. A shared-platform name's authorisation is counted from it. */
  last_verified_at: number | null;
  last_checked_at: number | null;
  last_check_outcome: 'verified' | 'mismatch' | 'unavailable' | null;
  last_check_detail: string;
  revoked_at: number | null;
  revoked_by: string | null;
  revoked_reason: string;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

const originOf = (row: Pick<DestinationRow, 'scheme' | 'host' | 'port'>): Origin => ({ scheme: row.scheme, host: row.host, port: row.port });

/** The name rules in force now: the built-in lists, the operator's, and this application's own host. */
export function hostPolicy(): HostPolicy {
  const denied = [...config.managed.denyHostSuffixes];
  const app = config.appUrl;
  if (app) {
    try {
      denied.push(new URL(app).hostname);
    } catch {
      /* a malformed APP_URL is reported elsewhere */
    }
  }
  return { deniedSuffixes: denied, sharedSuffixes: config.managed.sharedPlatformSuffixes };
}

/** An origin from user input, or a 400 that says what is wrong with it. */
export function originFromInput(raw: string): Origin {
  try {
    return parseOrigin(raw, hostPolicy());
  } catch (err) {
    if (err instanceof OriginRefusal) throw new HttpError(400, 'destination_refused', err.message, { reason: err.code });
    throw err;
  }
}

/** What kind of name this is under today's rules, or why it is no longer a destination at all. */
function policyOf(row: Pick<DestinationRow, 'scheme' | 'host' | 'port'>): { policy: MethodPolicy } | { refusal: string } {
  try {
    const policy = hostPolicy();
    assertSupportedScheme(row);
    checkHostName(row.host, policy);
    return { policy: methodPolicy(originOf(row), policy) };
  } catch (err) {
    if (err instanceof OriginRefusal) return { refusal: err.message };
    throw err;
  }
}

/**
 * The moment until which a row authorises runs, or null when it authorises
 * nothing. For a shared-platform name this is never later than the short
 * period after the last successful check, whatever `verified_until` holds.
 */
export function authorisedUntil(row: Pick<DestinationRow, 'scheme' | 'host' | 'port' | 'status' | 'verified_at' | 'verified_until' | 'last_verified_at'>): number | null {
  if (row.status !== 'verified' || row.verified_until === null) return null;
  const kind = policyOf(row);
  if ('refusal' in kind) return null;
  if (!kind.policy.sharedPlatform) return row.verified_until;
  const last = row.last_verified_at ?? row.verified_at ?? 0;
  return Math.min(row.verified_until, last + config.managed.sharedVerificationHours * HOUR_MS);
}

/** A verified row whose time has run out is "expired"; nothing stores that word. */
export function effectiveStatus(row: Parameters<typeof authorisedUntil>[0], now: number): ManagedDestinationDto['status'] {
  if (row.status === 'verified' && (authorisedUntil(row) ?? 0) <= now) return 'expired';
  return row.status;
}

function dto(row: DestinationRow, now: number, pending: Pick<ProbeRow, 'id' | 'created_at'> | null = null): ManagedDestinationDto {
  const origin = originOf(row);
  const kind = policyOf(row);
  const allowed = 'policy' in kind ? kind.policy.allowed : [];
  return {
    id: row.id,
    origin: originUrl(origin),
    scheme: row.scheme,
    host: row.host,
    port: row.port,
    status: effectiveStatus(row, now),
    method: row.method,
    methods_allowed: allowed,
    http_refusal: 'refusal' in kind ? kind.refusal : null,
    shared_platform: 'policy' in kind && kind.policy.sharedPlatform,
    challenge:
      row.status === 'revoked'
        ? null
        : {
            expires_at: iso(row.challenge_expires_at),
            dns: dnsChallenge(origin, row.token),
            http: allowed.includes('http') ? { url: httpChallengeUrl(origin, row.challenge_id), body: row.token, content_type: 'text/plain' } : null,
          },
    verified_at: isoOrNull(row.verified_at),
    verified_until: isoOrNull(row.status === 'verified' ? (authorisedUntil(row) ?? row.verified_until) : row.verified_until),
    last_check: row.last_checked_at !== null && row.last_check_outcome ? { at: iso(row.last_checked_at), outcome: row.last_check_outcome, detail: row.last_check_detail } : null,
    pending_check: pending ? { probe_id: pending.id, requested_at: iso(pending.created_at) } : null,
    revoked_at: isoOrNull(row.revoked_at),
    revoked_reason: row.status === 'revoked' ? row.revoked_reason : null,
    created_at: iso(row.created_at),
  };
}

// ---- create a challenge ------------------------------------------------------------------

const createSchema = z.object({
  /** `https://api.example.com` or `https://api.example.com:8443`. An origin: no path. Never http. */
  url: z.string().min(1).max(2048),
  method: z.enum(['dns', 'http']).default('dns'),
});

/**
 * Issues (or returns) the challenge for one origin. Admins only.
 * A verified origin keeps its challenge — the same record or file must stay
 * published for re-checks — so asking again returns it unchanged. A pending,
 * expired or revoked one gets a new challenge.
 */
export async function createDestination(auth: AuthContext, orgRef: string, body: unknown, ip: string | null = null, now = Date.now()): Promise<ManagedDestinationResponse & { created: boolean }> {
  const { org } = requireManaged(auth, orgRef, 'admin');
  const input = parse(createSchema, body);
  const origin = originFromInput(input.url);
  const policy = methodPolicy(origin, hostPolicy());
  if (!policy.allowed.includes(input.method)) {
    throw new HttpError(400, 'verification_method_refused', 'That verification method is not accepted for this origin.', { methods_allowed: policy.allowed });
  }
  const challengeExpires = now + config.managed.challengeDays * DAY_MS;

  return tx(async () => {
    const existing = await maybeOne<DestinationRow>(
      'SELECT * FROM parity.managed_destinations WHERE org_id = $1 AND scheme = $2 AND host = $3 AND port = $4 FOR UPDATE',
      [org.id, origin.scheme, origin.host, origin.port],
    );
    if (existing && effectiveStatus(existing, now) === 'verified') {
      return { destination: dto(existing, now, (await openProbe(org.id, existing.id)) ?? null), created: false };
    }
    if (existing && existing.status === 'pending' && existing.method === input.method && existing.challenge_expires_at > now) {
      return { destination: dto(existing, now, (await openProbe(org.id, existing.id)) ?? null), created: false };
    }
    // The token is made for exactly this organisation, origin, challenge and expiry (challenge.ts).
    const { challengeId, token } = issueChallenge({ orgId: org.id, origin, expiresAt: challengeExpires });
    let row: DestinationRow;
    if (existing) {
      // A probe still in flight was for the challenge this one replaces: it is closed, and its answer no longer counts.
      await discardOpenProbes(org.id, existing.id, 'challenge_replaced', now);
      row = (await maybeOne<DestinationRow>(
        `UPDATE parity.managed_destinations
            SET status = 'pending', method = $3, challenge_id = $4, token = $5, challenge_expires_at = $6, verified_at = NULL, verified_until = NULL,
                verified_by = NULL, last_verified_at = NULL, last_checked_at = NULL, last_check_outcome = NULL, last_check_detail = '', revoked_at = NULL,
                revoked_by = NULL, revoked_reason = '', updated_at = $7
          WHERE id = $1 AND org_id = $2 RETURNING *`,
        [existing.id, org.id, input.method, challengeId, token, challengeExpires, now],
      ))!;
    } else {
      const count = (await maybeOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM parity.managed_destinations WHERE org_id = $1', [org.id]))!.n;
      if (count >= config.managed.maxDestinations) {
        throw new HttpError(429, 'destination_limit', `A workspace can hold ${config.managed.maxDestinations} destinations. Revoke one that is no longer used.`, { limit: config.managed.maxDestinations });
      }
      row = (await maybeOne<DestinationRow>(
        `INSERT INTO parity.managed_destinations (id, org_id, scheme, host, port, status, method, challenge_id, token, challenge_expires_at, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11, $11) RETURNING *`,
        [`dst_${randomHex(8)}`, org.id, origin.scheme, origin.host, origin.port, input.method, challengeId, token, challengeExpires, auth.user.id, now],
      ))!;
    }
    await recordAudit({
      orgId: org.id,
      actor: actorOf(auth),
      action: 'managed.destination.challenge_created',
      targetType: 'managed_destination',
      targetId: row.id,
      metadata: { origin: originUrl(origin), method: input.method, reissued: Boolean(existing), shared_platform: policy.sharedPlatform },
      ip,
      at: now,
    });
    return { destination: dto(row, now), created: true };
  });
}

// ---- list and revoke -----------------------------------------------------------------------

export async function listDestinations(auth: AuthContext, orgRef: string, now = Date.now()): Promise<ManagedDestinationsResponse> {
  const { org } = requireManaged(auth, orgRef, 'viewer');
  const rows = await query<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE org_id = $1 ORDER BY created_at DESC, id LIMIT 200', [org.id]);
  const open = await query<Pick<ProbeRow, 'id' | 'destination_id' | 'created_at'>>(`SELECT id, destination_id, created_at FROM parity.managed_probes WHERE org_id = $1 AND status IN ('queued', 'dispatched')`, [org.id]);
  const pending = new Map(open.map((probe) => [probe.destination_id, probe]));
  return {
    destinations: rows.map((row) => dto(row, now, pending.get(row.id) ?? null)),
    verification_days: config.managed.verificationDays,
    shared_platform_verification_hours: config.managed.sharedVerificationHours,
  };
}

/** Withdraws a verification (or an unmet challenge). Admins only. Runs already handed out keep the list they were signed with. */
export async function revokeDestination(auth: AuthContext, orgRef: string, destinationId: string, ip: string | null = null, now = Date.now()): Promise<ManagedDestinationResponse> {
  const { org } = requireManaged(auth, orgRef, 'admin');
  return tx(async () => {
    const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2 FOR UPDATE', [destinationId, org.id]);
    if (!row) throw notFound();
    if (row.status === 'revoked') return { destination: dto(row, now) };
    const revoked = await revoke(row, { reason: 'Revoked by an administrator.', by: auth.user.id, cause: 'requested', audit: { actor: actorOf(auth), ip } }, now);
    return { destination: dto(revoked, now) };
  });
}

interface RevokeInput {
  reason: string;
  by: string | null;
  cause: 'requested' | 'recheck_failed';
  audit: Pick<AuditInput, 'actor' | 'ip'>;
}

/** Call inside `tx`, with the row locked. Queued runs that name the destination fail at hand-out. */
async function revoke(row: DestinationRow, input: RevokeInput, now: number): Promise<DestinationRow> {
  const updated = (await maybeOne<DestinationRow>(
    `UPDATE parity.managed_destinations SET status = 'revoked', verified_until = NULL, revoked_at = $3, revoked_by = $4, revoked_reason = $5, updated_at = $3
      WHERE id = $1 AND org_id = $2 RETURNING *`,
    [row.id, row.org_id, now, input.by, input.reason.slice(0, 500)],
  ))!;
  await discardOpenProbes(row.org_id, row.id, 'destination_revoked', now);
  await recordAudit({
    orgId: row.org_id,
    actor: input.audit.actor,
    action: 'managed.destination.revoked',
    targetType: 'managed_destination',
    targetId: row.id,
    metadata: { origin: originUrl(originOf(row)), cause: input.cause, was: row.status, reason: input.reason.slice(0, 300) },
    ip: input.audit.ip ?? null,
    at: now,
  });
  return updated;
}

// ---- the check --------------------------------------------------------------------------------

export type CheckOutcome =
  | { outcome: 'verified' }
  /** A definite negative answer. */
  | { outcome: 'mismatch'; code: string; detail: string }
  /** No answer could be obtained. Proves nothing either way. */
  | { outcome: 'unavailable'; detail: string; code?: string };

const mismatch = (code: string, detail: string): CheckOutcome => ({ outcome: 'mismatch', code, detail });

/**
 * What can be said about a row without asking anyone: whether its name is
 * still a destination, and whether its token is the one this server issued
 * for this row's own organisation, origin, challenge and expiry. Null when
 * nothing is wrong.
 */
export function standing(row: Pick<DestinationRow, 'org_id' | 'scheme' | 'host' | 'port' | 'method' | 'challenge_id' | 'token' | 'challenge_expires_at'>): CheckOutcome | null {
  const kind = policyOf(row);
  if ('refusal' in kind) return mismatch('host_refused', kind.refusal);
  if (!kind.policy.allowed.includes(row.method)) return mismatch('method_not_accepted', 'This verification method is no longer accepted for this origin.');
  if (!tokenIsBoundTo(row.token, { orgId: row.org_id, origin: originOf(row), challengeId: row.challenge_id, expiresAt: row.challenge_expires_at })) {
    return mismatch('token_binding', 'The token on record was not issued for this workspace, this origin, this challenge and this expiry. Ask for a new challenge.');
  }
  return null;
}

/** Whether a row's token can still establish or renew an authorisation at `now`. */
function tokenExpired(row: Pick<DestinationRow, 'scheme' | 'host' | 'port' | 'status' | 'challenge_expires_at'>, now: number): boolean {
  if (row.challenge_expires_at > now) return false;
  // A pending challenge nobody met in time; or a shared-platform name, whose token renews only until its own expiry.
  if (row.status === 'pending') return true;
  const kind = policyOf(row);
  return 'policy' in kind && kind.policy.sharedPlatform;
}

/**
 * The DNS method. Asks a fixed public resolver (never the host, and never an
 * address the answer names) for the TXT record, then for the host's
 * addresses. No database access, no state change.
 */
export async function checkByDns(row: Pick<DestinationRow, 'org_id' | 'scheme' | 'host' | 'port' | 'method' | 'challenge_id' | 'token' | 'challenge_expires_at'>): Promise<CheckOutcome> {
  const problem = standing(row);
  if (problem) return problem;
  const origin = originOf(row);
  const dns = getDnsResolver();

  const record = dnsChallenge(origin, row.token);
  const answer = await dns.txt(record.name);
  if (answer.status === 'unavailable') return { outcome: 'unavailable', detail: `The DNS record could not be looked up: ${answer.detail}.` };
  if (answer.status === 'none') return mismatch('record_missing', `No TXT record was found at ${record.name}.`);
  const found = answer.records.some((value) => {
    const text = value.trim();
    return text.startsWith(CHALLENGE_DNS_PREFIX) && safeEqual(text, record.value);
  });
  if (!found) return mismatch('record_mismatch', `TXT records exist at ${record.name}, but none of them holds this workspace's challenge.`);

  // Advisory: the executor validates the address of every connection. This refuses early a name that plainly is not a public API.
  const addresses = await dns.addresses(origin.host);
  if (addresses.status === 'unavailable') return { outcome: 'unavailable', detail: `The host's addresses could not be looked up: ${addresses.detail}.` };
  if (addresses.status === 'none') return mismatch('no_address', `${origin.host} does not resolve to any address.`);
  let denied: ReturnType<typeof parseBlocks>;
  try {
    denied = parseBlocks(config.managed.denyCidrs);
  } catch {
    // A broken operator setting must not open the check: fail closed, and not as the customer's fault.
    return { outcome: 'unavailable', detail: 'This service is misconfigured (its refused address blocks cannot be read).' };
  }
  const verdict = classifyAnswer(addresses.records, denied);
  if (!verdict.public) return mismatch('address_not_public', `${origin.host} resolves to an address that is not on the public internet (${verdict.reason}).`);
  return { outcome: 'verified' };
}

/** One atomic "take one of N per hour". False when the hour's allowance is used up. */
async function takeCheck(scope: 'destination' | 'org' | 'host', key: string, limit: number, now: number): Promise<boolean> {
  if (limit <= 0) return false;
  const window = Math.floor(now / HOUR_MS) * HOUR_MS;
  const rows = await query<{ count: number }>(
    `INSERT INTO parity.managed_check_counters AS c (scope, key, window_start, count) VALUES ($1, $2, $3, 1)
     ON CONFLICT (scope, key) DO UPDATE
        SET window_start = EXCLUDED.window_start, count = CASE WHEN c.window_start = EXCLUDED.window_start THEN c.count + 1 ELSE 1 END
      WHERE c.window_start <> EXCLUDED.window_start OR c.count < $4
     RETURNING count`,
    [scope, key, window, limit],
  );
  return rows.length > 0;
}

const tooManyChecks = (what: string, now: number): HttpError => {
  const retry = Math.max(1, Math.ceil((Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS - now) / 1000));
  return new HttpError(429, 'verification_rate_limited', `Too many verification attempts ${what} this hour. Publish the record or file first, then try again later.`, { retry_after: retry }, { 'Retry-After': String(retry) });
};

/** Who is behind a check: a person (now, or the one who asked for the probe), or the periodic job. */
export type Checker = { kind: 'user'; userId: string; actor: AuditInput['actor']; ip: string | null } | { kind: 'system' };

/** The challenge an outcome was obtained for. An outcome is applied only to the row that still holds it. */
export interface Expectation {
  id: string;
  orgId: string;
  challengeId: string;
  tokenSha256: string;
  /** When given, the row must still be in this state. */
  status?: DestinationRow['status'];
}

export const expectationOf = (row: DestinationRow): Expectation => ({ id: row.id, orgId: row.org_id, challengeId: row.challenge_id, tokenSha256: tokenDigest(row.token), status: row.status });

/**
 * Applies an outcome to the row it was obtained for, in one transaction with
 * the row locked. Returns null when the row is no longer the one the outcome
 * is about (revoked, or its challenge re-issued, meanwhile): the outcome is
 * discarded.
 *
 * `verified` is written only after the row is examined once more, here:
 * its name must still be a destination, its token must be bound to this row's
 * organisation, origin, challenge and expiry, and that token must not have
 * run out. A shared-platform name is given hours, and only for a person.
 */
export async function applyOutcome(expected: Expectation, reported: CheckOutcome, who: Checker, now: number): Promise<{ row: DestinationRow; outcome: CheckOutcome } | null> {
  return tx(async () => {
    const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2 FOR UPDATE', [expected.id, expected.orgId]);
    if (!row || row.status === 'revoked' || row.challenge_id !== expected.challengeId || tokenDigest(row.token) !== expected.tokenSha256) return null;
    if (expected.status && row.status !== expected.status) return null;

    const kind = policyOf(row);
    const shared = 'policy' in kind && kind.policy.sharedPlatform;
    let outcome = reported;
    if (outcome.outcome === 'verified') {
      // Never on the word of the check alone.
      outcome = standing(row) ?? outcome;
    }
    if (outcome.outcome === 'verified' && tokenExpired(row, now)) {
      outcome = { outcome: 'unavailable', code: 'challenge_expired', detail: 'The challenge expired before the check was answered. Ask for a new one.' };
    }
    if (outcome.outcome === 'verified' && shared && who.kind !== 'user') {
      // A shared-platform name is never renewed without a person asking.
      return { row, outcome: { outcome: 'unavailable', code: 'explicit_only', detail: 'A shared-platform host is only re-verified when a person asks.' } };
    }

    const actor: AuditInput['actor'] = who.kind === 'user' ? who.actor : {};
    const ip = who.kind === 'user' ? who.ip : null;
    const userId = who.kind === 'user' ? who.userId : null;
    const detail = outcome.outcome === 'verified' ? '' : outcome.detail.slice(0, 500);
    const base = { orgId: row.org_id, actor, targetType: 'managed_destination', targetId: row.id, ip, at: now } as const;
    const facts = { origin: originUrl(originOf(row)), method: row.method, by: who.kind === 'system' ? 'periodic re-check' : 'person', shared_platform: shared };

    if (outcome.outcome === 'verified') {
      const until = shared ? now + config.managed.sharedVerificationHours * HOUR_MS : now + config.managed.verificationDays * DAY_MS;
      const first = row.status === 'pending';
      const updated = (await maybeOne<DestinationRow>(
        `UPDATE parity.managed_destinations
            SET status = 'verified', verified_at = COALESCE(verified_at, $3), verified_until = $4, verified_by = COALESCE(verified_by, $5), last_verified_at = $3,
                last_checked_at = $3, last_check_outcome = 'verified', last_check_detail = '', updated_at = $3
          WHERE id = $1 AND org_id = $2 RETURNING *`,
        [row.id, row.org_id, now, until, userId],
      ))!;
      await recordAudit({ ...base, action: first ? 'managed.destination.verified' : 'managed.destination.rechecked', metadata: { ...facts, verified_until: iso(until) } });
      return { row: updated, outcome };
    }
    if (outcome.outcome === 'mismatch' && row.status === 'verified') {
      // A failed re-check withdraws the verification at once.
      await exec(`UPDATE parity.managed_destinations SET last_checked_at = $3, last_check_outcome = 'mismatch', last_check_detail = $4 WHERE id = $1 AND org_id = $2`, [row.id, row.org_id, now, detail]);
      const revoked = await revoke({ ...row, last_checked_at: now }, { reason: `Re-check failed: ${detail}`, by: userId, cause: 'recheck_failed', audit: { actor, ip } }, now);
      return { row: revoked, outcome };
    }
    const updated = (await maybeOne<DestinationRow>(
      `UPDATE parity.managed_destinations SET last_checked_at = $3, last_check_outcome = $4, last_check_detail = $5, updated_at = $3 WHERE id = $1 AND org_id = $2 RETURNING *`,
      [row.id, row.org_id, now, outcome.outcome, detail],
    ))!;
    await recordAudit({ ...base, action: 'managed.destination.check_failed', metadata: { ...facts, outcome: outcome.outcome, code: outcome.code ?? 'unavailable', status: row.status } });
    return { row: updated, outcome };
  });
}

/**
 * Checks a challenge: the first verification, or a re-check of an existing
 * one. Admins only.
 *
 * DNS method: answered at once (200): what was found; a failed first attempt
 * leaves the challenge pending, a failed re-check revokes.
 *
 * HTTP method: a probe is stored for the executor and the answer is 202 with
 * `check.outcome: "pending"`. Nothing is requested from the host by this
 * application; the destination changes when the executor's signed result
 * arrives (`pending_check` on the destination until then, `last_check` after).
 * With no executor connected that can carry out probes, the answer is 503
 * `verification_probe_unavailable` and nothing is stored or counted.
 */
export async function checkDestination(auth: AuthContext, orgRef: string, destinationId: string, ip: string | null = null, now = Date.now()): Promise<ManagedDestinationResponse & { check: ManagedDestinationCheck }> {
  const { org } = requireManaged(auth, orgRef, 'admin');
  const found = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2', [destinationId, org.id]);
  if (!found) throw notFound();
  if (found.status === 'revoked') throw conflict('destination_revoked', 'This verification was revoked. Ask for a new challenge.');
  if (tokenExpired(found, now)) throw conflict('challenge_expired', 'This challenge has expired. Ask for a new one.');

  let executorId: string | null = null;
  if (found.method === 'http') {
    executorId = await probeExecutor(now);
    if (!executorId) throw probeUnavailable();
    // A check already in flight is the answer to asking again: nothing more is sent, nothing is counted.
    const open = await openProbe(org.id, found.id);
    if (open) return { destination: dto(found, now, open), check: { outcome: 'pending', probe_id: open.id } };
  }

  await tx(async () => {
    // Counted before anything is sent, and counted whatever the answer turns out to be.
    if (!(await takeCheck('destination', found.id, config.managed.checksPerDestinationPerHour, now))) throw tooManyChecks('for this destination', now);
    if (!(await takeCheck('org', org.id, config.managed.checksPerOrgPerHour, now))) throw tooManyChecks('in this workspace', now);
    if (!(await takeCheck('host', found.host, config.managed.checksPerHostPerHour, now))) throw tooManyChecks('for this host', now);
  });
  const who: Checker = { kind: 'user', userId: auth.user.id, actor: actorOf(auth), ip };

  if (found.method === 'http') {
    // What needs no request is settled here; only a row in good standing costs the host a request.
    const problem = standing(found);
    if (!problem) {
      const { probe, created } = await enqueueProbe({ orgId: org.id, destinationId: found.id, host: found.host, port: found.port, challengeId: found.challenge_id, token: found.token, requestedBy: auth.user.id, executorId: executorId! }, now);
      if (created) {
        await recordAudit({ orgId: org.id, actor: who.actor, action: 'managed.destination.probe_requested', targetType: 'managed_destination', targetId: found.id, metadata: { origin: originUrl(originOf(found)), probe_id: probe.id, executor_id: executorId }, ip, at: now });
      }
      return { destination: dto(found, now, probe), check: { outcome: 'pending', probe_id: probe.id } };
    }
    const applied = await applyOutcome(expectationOf(found), problem, who, now);
    if (!applied) throw conflict('destination_changed', 'This destination changed while it was being checked. Try again.');
    return { destination: dto(applied.row, now), check: applied.outcome };
  }

  const applied = await applyOutcome(expectationOf(found), await checkByDns(found), who, now);
  if (!applied) throw conflict('destination_changed', 'This destination changed while it was being checked. Try again.');
  return { destination: dto(applied.row, now), check: applied.outcome };
}

export interface RecheckResult {
  /** DNS-method verifications looked up and settled in this tick. */
  checked: number;
  extended: number;
  revoked: number;
  unavailable: number;
  /** HTTP-method verifications for which a probe was stored for the executor; their answer arrives later. */
  probes_queued: number;
}

/**
 * The periodic job: re-checks verifications whose last check is older than
 * `recheckDays`, oldest first, a bounded number per tick. One check per
 * destination per interval, so it adds no request the limits above would not
 * allow.
 *
 * NEVER a shared-platform name: its authorisation is renewed only when a
 * person asks. HTTP-method verifications are re-checked by a probe, and only
 * while an executor that can carry one out is connected; this job sends
 * nothing to any host.
 */
export async function recheckDueDestinations(now = Date.now(), limit = 20): Promise<RecheckResult> {
  let executorId: string | null = null;
  try {
    executorId = await probeExecutor(now);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
  }
  const due = await query<DestinationRow>(
    `SELECT d.* FROM parity.managed_destinations d
      WHERE d.status = 'verified' AND d.verified_until > $1 AND COALESCE(d.last_checked_at, 0) < $2 AND (d.method = 'dns' OR $4::boolean)
        AND NOT EXISTS (SELECT 1 FROM parity.managed_probes p WHERE p.destination_id = d.id AND p.status IN ('queued', 'dispatched'))
      ORDER BY d.last_checked_at NULLS FIRST LIMIT $3`,
    [now, now - config.managed.recheckDays * DAY_MS, limit, executorId !== null],
  );
  const result: RecheckResult = { checked: 0, extended: 0, revoked: 0, unavailable: 0, probes_queued: 0 };
  for (const row of due) {
    const kind = policyOf(row);
    if ('policy' in kind && kind.policy.sharedPlatform) {
      // Not re-checked. If the row promises more than a shared-platform name may have (the suffix was declared
      // shared after it was verified), the stored promise is cut down to what is actually honoured.
      const until = authorisedUntil(row);
      if (until !== null && until < (row.verified_until ?? 0)) await exec('UPDATE parity.managed_destinations SET verified_until = $3, updated_at = $4 WHERE id = $1 AND org_id = $2 AND verified_until > $3', [row.id, row.org_id, until, now]);
      continue;
    }
    if (row.method === 'http') {
      const problem = standing(row);
      if (problem) {
        const applied = await applyOutcome(expectationOf(row), problem, { kind: 'system' }, now);
        if (applied) {
          result.checked++;
          if (applied.row.status === 'revoked') result.revoked++;
        }
        continue;
      }
      const { created } = await enqueueProbe({ orgId: row.org_id, destinationId: row.id, host: row.host, port: row.port, challengeId: row.challenge_id, token: row.token, requestedBy: null, executorId: executorId! }, now);
      if (created) result.probes_queued++;
      continue;
    }
    const applied = await applyOutcome(expectationOf(row), await checkByDns(row), { kind: 'system' }, now);
    if (!applied) continue;
    result.checked++;
    if (applied.outcome.outcome === 'verified') result.extended++;
    else if (applied.row.status === 'revoked') result.revoked++;
    else result.unavailable++;
  }
  return result;
}

// ---- what dispatch asks -------------------------------------------------------------------------

/**
 * The verification that authorises a run to `origin` for this workspace right
 * now, or a 403 that says which rule failed. An unverified origin, an expired
 * verification, a revoked one, a plain-http origin and another workspace's
 * verified origin all end here: the query is scoped by `orgId` and by the
 * exact scheme, host and port, so another workspace's row, a sibling
 * deployment's, a parent domain's or a sub-domain's is simply not found.
 */
export async function requireVerifiedDestination(orgId: string, origin: Origin, now: number): Promise<DestinationRow> {
  const refuse = (code: string, message: string): HttpError => new HttpError(403, code, message, { origin: originUrl(origin) });
  try {
    assertSupportedScheme(origin);
    checkHostName(origin.host, hostPolicy());
    methodPolicy(origin, hostPolicy());
  } catch (err) {
    if (err instanceof OriginRefusal) throw refuse('destination_refused', err.message);
    throw err;
  }
  const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE org_id = $1 AND scheme = $2 AND host = $3 AND port = $4', [orgId, origin.scheme, origin.host, origin.port]);
  if (!row || row.status === 'pending') throw refuse('destination_not_verified', `${originUrl(origin)} has not been verified by this workspace. Verify that you control it first.`);
  if (row.status === 'revoked') throw refuse('destination_revoked', `The verification of ${originUrl(origin)} was revoked. Verify it again.`);
  if ((authorisedUntil(row) ?? 0) <= now) throw refuse('destination_expired', `The verification of ${originUrl(origin)} has expired. Check it again.`);
  return row;
}

/**
 * Whether a stored destination still authorises a run, at hand-out. No
 * exceptions: the row and the moment its authorisation ends (which is what
 * the signed job carries, and what the executor enforces on every request),
 * or a reason.
 */
export async function destinationStillVerified(orgId: string, destinationId: string, expectedOrigin: string, now: number): Promise<{ row: DestinationRow; until: number } | { problem: string }> {
  const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2', [destinationId, orgId]);
  if (!row) return { problem: `the destination ${expectedOrigin} no longer exists` };
  if (originUrl(originOf(row)) !== expectedOrigin) return { problem: `the destination ${expectedOrigin} changed` };
  if (row.status !== 'verified') return { problem: `the verification of ${expectedOrigin} was withdrawn` };
  if ('refusal' in policyOf(row)) return { problem: `${expectedOrigin} is no longer accepted as a destination` };
  const until = authorisedUntil(row) ?? 0;
  if (until <= now) return { problem: `the verification of ${expectedOrigin} expired` };
  return { row, until };
}
