/**
 * Destination verification: a workspace proves it controls an origin before
 * any managed run may be sent to it (MANAGED_EXECUTION.md §5.1).
 *
 * OWNERSHIP SCOPE. A verification covers exactly one origin — scheme, host
 * name and port — for exactly one workspace. Not sub-domains, not the parent
 * domain, not another port, not the other scheme, not another workspace
 * (which must verify the same origin itself, with its own token).
 *
 * METHODS.
 *   dns   a TXT record at `_parity-challenge.<host>` holding
 *         `parity-challenge=<token>`. Proves control of the name's DNS.
 *   http  `GET https://<host>[:port]/.well-known/parity-challenge/<id>` answers
 *         200, `text/plain`, with the token as its body. The token is not in
 *         the URL, so a page that echoes its own address cannot pass. TLS
 *         only, no redirect followed, one request, a small body.
 *   Which origins may use `http` is decided by hosts.ts::methodPolicy: not
 *   plain-http origins and not names under a shared-platform suffix.
 *
 * Both methods also require every address the host resolves to (A and AAAA)
 * to be public by address-policy.ts, checked before any request is made.
 *
 * EXPIRY. A verification authorises runs for `verificationDays` (30) after its
 * last successful check. Re-checking — by a person or by the periodic job —
 * extends it. A re-check that gets a DEFINITE negative answer (the record is
 * gone or different, the URL answers something else, the host now resolves to
 * a non-public address) revokes the verification at once. A re-check that
 * could not get an answer (resolver down, host unreachable) changes nothing:
 * it neither extends nor revokes, and the verification runs out on its own.
 *
 * ABUSE BOUND. Checks are counted per destination, per workspace and per host
 * name across all workspaces, per hour, in the database. The HTTP method
 * sends at most one GET per check, so the number of requests this service
 * sends to a host nobody has verified is bounded by those three limits.
 *
 * Every state change is written to the audit log with who did it.
 */
import { z } from 'zod';
import type { ManagedDestinationDto, ManagedDestinationResponse, ManagedDestinationsResponse } from '../../lib/api-types.ts';
import type { AuthContext } from '../access.ts';
import { getDnsResolver } from '../adapters/dns/index.ts';
import { getHttpProbe } from '../adapters/probe/index.ts';
import { actorOf, recordAudit, type AuditInput } from '../audit.ts';
import { safeEqual } from '../crypto.ts';
import { exec, maybeOne, query, tx } from '../db.ts';
import { config } from '../env.ts';
import { HttpError, conflict, notFound } from '../errors.ts';
import { iso, isoOrNull, parse } from '../http.ts';
import { classifyAnswer, parseBlocks } from './address-policy.ts';
import { requireManaged } from './gate.ts';
import {
  CHALLENGE_DNS_PREFIX,
  OriginRefusal,
  checkHostName,
  dnsChallenge,
  httpChallengeUrl,
  methodPolicy,
  originUrl,
  parseOrigin,
  type HostPolicy,
  type Origin,
  type Scheme,
  type VerificationMethod,
} from './hosts.ts';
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

/** A verified row whose time has run out is "expired"; nothing stores that word. */
export function effectiveStatus(row: Pick<DestinationRow, 'status' | 'verified_until'>, now: number): ManagedDestinationDto['status'] {
  if (row.status === 'verified' && (row.verified_until ?? 0) <= now) return 'expired';
  return row.status;
}

function dto(row: DestinationRow, now: number): ManagedDestinationDto {
  const origin = originOf(row);
  let policy: ReturnType<typeof methodPolicy> | null = null;
  try {
    policy = methodPolicy(origin, hostPolicy());
  } catch {
    // The name was acceptable when the row was written and is refused now (the deny-list grew).
  }
  const allowed = policy?.allowed ?? [];
  return {
    id: row.id,
    origin: originUrl(origin),
    scheme: row.scheme,
    host: row.host,
    port: row.port,
    status: effectiveStatus(row, now),
    method: row.method,
    methods_allowed: allowed,
    http_refusal: policy ? policy.httpRefusal : 'This host name is no longer accepted as a destination.',
    challenge:
      row.status === 'revoked'
        ? null
        : {
            expires_at: iso(row.challenge_expires_at),
            dns: dnsChallenge(origin, row.token),
            http: allowed.includes('http') ? { url: httpChallengeUrl(origin, row.challenge_id), body: row.token, content_type: 'text/plain' } : null,
          },
    verified_at: isoOrNull(row.verified_at),
    verified_until: isoOrNull(row.verified_until),
    last_check: row.last_checked_at !== null && row.last_check_outcome ? { at: iso(row.last_checked_at), outcome: row.last_check_outcome, detail: row.last_check_detail } : null,
    revoked_at: isoOrNull(row.revoked_at),
    revoked_reason: row.status === 'revoked' ? row.revoked_reason : null,
    created_at: iso(row.created_at),
  };
}

const newChallenge = (): { challengeId: string; token: string } => ({ challengeId: randomHex(16), token: `pc_${randomHex(32)}` });

// ---- create a challenge ------------------------------------------------------------------

const createSchema = z.object({
  /** `https://api.example.com` or `https://api.example.com:8443`. An origin: no path. */
  url: z.string().min(1).max(2048),
  method: z.enum(['dns', 'http']).default('dns'),
  /** Required to verify a plain-http origin: the explicit opt-in of MANAGED_EXECUTION.md §5.2. */
  allow_plaintext: z.boolean().optional(),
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
  if (origin.scheme === 'http' && input.allow_plaintext !== true) {
    throw new HttpError(400, 'destination_refused', 'A plain-http origin sends requests and credentials unencrypted. Use https, or confirm with allow_plaintext that this origin is meant to be reached over http.', { reason: 'plaintext_not_confirmed' });
  }
  const policy = methodPolicy(origin, hostPolicy());
  if (!policy.allowed.includes(input.method)) {
    throw new HttpError(400, 'verification_method_refused', policy.httpRefusal ?? 'That verification method is not accepted for this origin.', { methods_allowed: policy.allowed });
  }
  const challengeExpires = now + config.managed.challengeDays * DAY_MS;

  return tx(async () => {
    const existing = await maybeOne<DestinationRow>(
      'SELECT * FROM parity.managed_destinations WHERE org_id = $1 AND scheme = $2 AND host = $3 AND port = $4 FOR UPDATE',
      [org.id, origin.scheme, origin.host, origin.port],
    );
    if (existing && effectiveStatus(existing, now) === 'verified') {
      return { destination: dto(existing, now), created: false };
    }
    if (existing && existing.status === 'pending' && existing.method === input.method && existing.challenge_expires_at > now) {
      return { destination: dto(existing, now), created: false };
    }
    const { challengeId, token } = newChallenge();
    let row: DestinationRow;
    if (existing) {
      row = (await maybeOne<DestinationRow>(
        `UPDATE parity.managed_destinations
            SET status = 'pending', method = $3, challenge_id = $4, token = $5, challenge_expires_at = $6, verified_at = NULL, verified_until = NULL,
                verified_by = NULL, last_checked_at = NULL, last_check_outcome = NULL, last_check_detail = '', revoked_at = NULL, revoked_by = NULL,
                revoked_reason = '', updated_at = $7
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
  return { destinations: rows.map((row) => dto(row, now)), verification_days: config.managed.verificationDays };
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
  | { outcome: 'unavailable'; detail: string };

const mismatch = (code: string, detail: string): CheckOutcome => ({ outcome: 'mismatch', code, detail });

/**
 * Asks the world whether the challenge is met. No database access, no state
 * change. Order: name rules, then (dns) the TXT record, then the host's
 * addresses, and only then (http) the one GET.
 */
export async function probeDestination(row: Pick<DestinationRow, 'scheme' | 'host' | 'port' | 'method' | 'challenge_id' | 'token'>): Promise<CheckOutcome> {
  const origin = originOf(row);
  const policy = hostPolicy();
  try {
    checkHostName(origin.host, policy);
    if (!methodPolicy(origin, policy).allowed.includes(row.method)) return mismatch('method_not_accepted', 'This verification method is no longer accepted for this origin. Verify it by DNS.');
  } catch (err) {
    if (err instanceof OriginRefusal) return mismatch('host_refused', err.message);
    throw err;
  }
  const dns = getDnsResolver();

  if (row.method === 'dns') {
    const record = dnsChallenge(origin, row.token);
    const answer = await dns.txt(record.name);
    if (answer.status === 'unavailable') return { outcome: 'unavailable', detail: `The DNS record could not be looked up: ${answer.detail}.` };
    if (answer.status === 'none') return mismatch('record_missing', `No TXT record was found at ${record.name}.`);
    const found = answer.records.some((value) => {
      const text = value.trim();
      return text.startsWith(CHALLENGE_DNS_PREFIX) && safeEqual(text, record.value);
    });
    if (!found) return mismatch('record_mismatch', `TXT records exist at ${record.name}, but none of them holds this workspace's challenge.`);
  }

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

  if (row.method === 'http') {
    const url = httpChallengeUrl(origin, row.challenge_id);
    const response = await getHttpProbe().get(url);
    if (response.status === 'unreachable') return { outcome: 'unavailable', detail: `${url} could not be fetched: ${response.detail}.` };
    if (response.httpStatus >= 300 && response.httpStatus < 400) return mismatch('redirect', `${url} answered with a redirect (${response.httpStatus}). Redirects are never followed: serve the token at that exact address.`);
    if (response.httpStatus !== 200) return mismatch('http_status', `${url} answered ${response.httpStatus}, not 200.`);
    if (!/^text\/plain\s*(;|$)/i.test(response.contentType ?? '')) return mismatch('content_type', `${url} must be served as text/plain.`);
    if (response.truncated || !safeEqual(response.body.trim(), row.token)) return mismatch('token_mismatch', `${url} did not answer with this workspace's token.`);
  }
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

type Checker = { kind: 'user'; auth: AuthContext; ip: string | null } | { kind: 'system' };

/** Applies an outcome to the row it was obtained for. Returns null when the row changed underneath. */
async function applyOutcome(before: DestinationRow, outcome: CheckOutcome, who: Checker, now: number): Promise<DestinationRow | null> {
  return tx(async () => {
    const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2 FOR UPDATE', [before.id, before.org_id]);
    // The answer was for a challenge that is no longer the row's (revoked or re-issued meanwhile): discard it.
    if (!row || row.status !== before.status || row.challenge_id !== before.challenge_id || row.token !== before.token) return null;
    const actor: AuditInput['actor'] = who.kind === 'user' ? actorOf(who.auth) : {};
    const ip = who.kind === 'user' ? who.ip : null;
    const detail = outcome.outcome === 'verified' ? '' : outcome.detail.slice(0, 500);
    const base = { orgId: row.org_id, actor, targetType: 'managed_destination', targetId: row.id, ip, at: now } as const;
    const facts = { origin: originUrl(originOf(row)), method: row.method, by: who.kind === 'system' ? 'periodic re-check' : 'person' };

    if (outcome.outcome === 'verified') {
      const until = now + config.managed.verificationDays * DAY_MS;
      const first = row.status === 'pending';
      const updated = (await maybeOne<DestinationRow>(
        `UPDATE parity.managed_destinations
            SET status = 'verified', verified_at = COALESCE(verified_at, $3), verified_until = $4, verified_by = COALESCE(verified_by, $5),
                last_checked_at = $3, last_check_outcome = 'verified', last_check_detail = '', updated_at = $3
          WHERE id = $1 AND org_id = $2 RETURNING *`,
        [row.id, row.org_id, now, until, who.kind === 'user' ? who.auth.user.id : null],
      ))!;
      await recordAudit({ ...base, action: first ? 'managed.destination.verified' : 'managed.destination.rechecked', metadata: { ...facts, verified_until: iso(until) } });
      return updated;
    }
    if (outcome.outcome === 'mismatch' && row.status === 'verified') {
      // A failed re-check withdraws the verification at once.
      await exec(`UPDATE parity.managed_destinations SET last_checked_at = $3, last_check_outcome = 'mismatch', last_check_detail = $4 WHERE id = $1 AND org_id = $2`, [row.id, row.org_id, now, detail]);
      return revoke({ ...row, last_checked_at: now }, { reason: `Re-check failed: ${detail}`, by: who.kind === 'user' ? who.auth.user.id : null, cause: 'recheck_failed', audit: { actor, ip } }, now);
    }
    const updated = (await maybeOne<DestinationRow>(
      `UPDATE parity.managed_destinations SET last_checked_at = $3, last_check_outcome = $4, last_check_detail = $5, updated_at = $3 WHERE id = $1 AND org_id = $2 RETURNING *`,
      [row.id, row.org_id, now, outcome.outcome, detail],
    ))!;
    await recordAudit({ ...base, action: 'managed.destination.check_failed', metadata: { ...facts, outcome: outcome.outcome, code: outcome.outcome === 'mismatch' ? outcome.code : 'unavailable', status: row.status } });
    return updated;
  });
}

/**
 * Checks a challenge now: the first verification, or a re-check of an existing
 * one. Admins only. The answer says what was found; a failed first attempt
 * leaves the challenge pending, a failed re-check revokes.
 */
export async function checkDestination(auth: AuthContext, orgRef: string, destinationId: string, ip: string | null = null, now = Date.now()): Promise<ManagedDestinationResponse & { check: CheckOutcome }> {
  const { org } = requireManaged(auth, orgRef, 'admin');
  const row = await tx(async () => {
    const found = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2', [destinationId, org.id]);
    if (!found) throw notFound();
    if (found.status === 'revoked') throw conflict('destination_revoked', 'This verification was revoked. Ask for a new challenge.');
    if (found.status === 'pending' && found.challenge_expires_at <= now) throw conflict('challenge_expired', 'This challenge has expired. Ask for a new one.');
    // Counted before anything is sent, and counted whatever the answer turns out to be.
    if (!(await takeCheck('destination', found.id, config.managed.checksPerDestinationPerHour, now))) throw tooManyChecks('for this destination', now);
    if (!(await takeCheck('org', org.id, config.managed.checksPerOrgPerHour, now))) throw tooManyChecks('in this workspace', now);
    if (!(await takeCheck('host', found.host, config.managed.checksPerHostPerHour, now))) throw tooManyChecks('for this host', now);
    return found;
  });
  const outcome = await probeDestination(row);
  const updated = await applyOutcome(row, outcome, { kind: 'user', auth, ip }, now);
  if (!updated) throw conflict('destination_changed', 'This destination changed while it was being checked. Try again.');
  return { destination: dto(updated, now), check: outcome };
}

/**
 * The periodic job: re-checks verifications whose last successful check is
 * older than `recheckDays`, oldest first, a bounded number per tick. One
 * check per destination per interval, so it adds no request the limits above
 * would not allow.
 */
export async function recheckDueDestinations(now = Date.now(), limit = 20): Promise<{ checked: number; extended: number; revoked: number; unavailable: number }> {
  const due = await query<DestinationRow>(
    `SELECT * FROM parity.managed_destinations
      WHERE status = 'verified' AND verified_until > $1 AND COALESCE(last_checked_at, 0) < $2
      ORDER BY last_checked_at NULLS FIRST LIMIT $3`,
    [now, now - config.managed.recheckDays * DAY_MS, limit],
  );
  const result = { checked: 0, extended: 0, revoked: 0, unavailable: 0 };
  for (const row of due) {
    const outcome = await probeDestination(row);
    const updated = await applyOutcome(row, outcome, { kind: 'system' }, now);
    if (!updated) continue;
    result.checked++;
    if (outcome.outcome === 'verified') result.extended++;
    else if (updated.status === 'revoked') result.revoked++;
    else result.unavailable++;
  }
  return result;
}

// ---- what dispatch asks -------------------------------------------------------------------------

/**
 * The verification that authorises a run to `origin` for this workspace right
 * now, or a 403 that says which rule failed. An unverified origin, an expired
 * verification, a revoked one and another workspace's verified origin all end
 * here: the query is scoped by `orgId`, so another workspace's row is simply
 * not found.
 */
export async function requireVerifiedDestination(orgId: string, origin: Origin, now: number): Promise<DestinationRow> {
  const refuse = (code: string, message: string): HttpError => new HttpError(403, code, message, { origin: originUrl(origin) });
  try {
    checkHostName(origin.host, hostPolicy());
    methodPolicy(origin, hostPolicy());
  } catch (err) {
    if (err instanceof OriginRefusal) throw refuse('destination_refused', err.message);
    throw err;
  }
  const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE org_id = $1 AND scheme = $2 AND host = $3 AND port = $4', [orgId, origin.scheme, origin.host, origin.port]);
  if (!row || row.status === 'pending') throw refuse('destination_not_verified', `${originUrl(origin)} has not been verified by this workspace. Verify that you control it first.`);
  if (row.status === 'revoked') throw refuse('destination_revoked', `The verification of ${originUrl(origin)} was revoked. Verify it again.`);
  if ((row.verified_until ?? 0) <= now) throw refuse('destination_expired', `The verification of ${originUrl(origin)} has expired. Check it again.`);
  return row;
}

/** Whether a stored destination still authorises a run, at hand-out. No exceptions: a reason or null. */
export async function destinationStillVerified(orgId: string, destinationId: string, expectedOrigin: string, now: number): Promise<{ row: DestinationRow } | { problem: string }> {
  const row = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2', [destinationId, orgId]);
  if (!row) return { problem: `the destination ${expectedOrigin} no longer exists` };
  if (originUrl(originOf(row)) !== expectedOrigin) return { problem: `the destination ${expectedOrigin} changed` };
  if (row.status !== 'verified') return { problem: `the verification of ${expectedOrigin} was withdrawn` };
  if ((row.verified_until ?? 0) <= now) return { problem: `the verification of ${expectedOrigin} expired` };
  try {
    checkHostName(row.host, hostPolicy());
  } catch {
    return { problem: `${expectedOrigin} is no longer accepted as a destination` };
  }
  return { row };
}
