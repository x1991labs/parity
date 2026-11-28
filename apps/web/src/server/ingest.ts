/**
 * Report ingestion (`POST /api/v1/ingest`).
 *
 * Authenticated by a project token; a token can only ever write to its own
 * project. Idempotent on (project_id, report.run.id).
 */
import type { IngestResponse } from '../lib/api-types.ts';
import { capture } from './adapters/analytics/index.ts';
import { takeToken } from './adapters/ratelimit/index.ts';
import { artifactPrefix, deleteArtifacts, enqueueBlobPurge, packArtifacts, writeArtifacts } from './artifacts.ts';
import { recordAudit } from './audit.ts';
import { background } from './background.ts';
import { safeEqual, sha256Hex } from './crypto.ts';
import { exec, jsonb, maybeOne, query, tx, valuesClause, type Param } from './db.ts';
import { can, limitsFor, planRequired, requireCapability } from './entitlements.ts';
import { config } from './env.ts';
import { HttpError, conflict, rateLimited, tooLarge, unauthorized } from './errors.ts';
import { appOrigin, bearer, clientIp, parse, parseJsonBuffer, readBody } from './http.ts';
import { newId } from './ids.ts';
import { enqueueRunFailedEmails, processOutbox } from './outbox.ts';
import { reportSchema, type ParsedReport } from './report-schema.ts';
import { purgeExpired } from './retention.ts';
import { isHttpUrl } from './schemas.ts';
import { authenticateToken, type TokenAuth } from './tokens.ts';

type Scenario = ParsedReport['scenarios'][number];
type Step = Scenario['steps'][number];
type Exchange = NonNullable<Step['baseline']>;

export const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
]);
export const REDACTED = '[REDACTED]';

// ---- sanitising ------------------------------------------------------------

function redactHeaders(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    if (SENSITIVE_HEADERS.has(name.toLowerCase())) headers[name] = REDACTED;
  }
}

/** Removes `user:password@` from a URL; leaves anything unparsable untouched. */
export function stripUrlCredentials(value: string): string {
  if (!value.includes('@')) return value;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

function sanitizeExchange(exchange: Exchange | undefined): void {
  if (!exchange) return;
  if (exchange.request) {
    redactHeaders(exchange.request.headers);
    exchange.request.url = stripUrlCredentials(exchange.request.url);
  }
  if (exchange.response) redactHeaders(exchange.response.headers);
}

/** Defence in depth: the CLI redacts already, the server does it again. */
function sanitizeScenario(scenario: Scenario): void {
  for (const step of scenario.steps) {
    sanitizeExchange(step.baseline);
    sanitizeExchange(step.candidate);
    for (const difference of step.differences) {
      if (difference.location === 'header' && SENSITIVE_HEADERS.has(difference.path.toLowerCase())) {
        if ('baseline' in difference) difference.baseline = REDACTED;
        if ('candidate' in difference) difference.candidate = REDACTED;
        difference.redacted = true;
      }
    }
  }
}

const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

function stripBodies(exchange: Exchange | undefined): void {
  if (!exchange) return;
  if (exchange.request) {
    delete exchange.request.body;
    delete exchange.request.body_text;
  }
  if (exchange.response) {
    delete exchange.response.body;
    delete exchange.response.body_text;
    exchange.response.truncated = true;
  }
}

/**
 * Brings an over-limit scenario under the per-scenario limit by removing the
 * heaviest parts first. Returns true when anything was removed.
 */
function truncateScenario(scenario: Scenario, limit: number): boolean {
  if (byteLength(scenario) <= limit) return false;
  (scenario as Record<string, unknown>).truncated = true;
  for (const step of scenario.steps) {
    stripBodies(step.baseline);
    stripBodies(step.candidate);
  }
  if (byteLength(scenario) <= limit) return true;
  for (const step of scenario.steps) {
    delete step.extracted;
    for (const difference of step.differences) {
      delete difference.baseline;
      delete difference.candidate;
    }
  }
  if (byteLength(scenario) <= limit) return true;
  for (const step of scenario.steps) {
    delete step.baseline;
    delete step.candidate;
  }
  if (byteLength(scenario) <= limit) return true;
  throw new HttpError(413, 'scenario_too_large', 'A scenario exceeds the size limit even without payloads');
}

/** Deterministic JSON so the idempotency hash ignores key order and whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

// ---- core ------------------------------------------------------------------

export interface IngestOptions {
  /** Absolute origin used to build the run URL. */
  origin: string;
  ip?: string | null;
  /** Internal (seed script only): backdate the ingestion time. */
  ingestedAt?: number;
  /** Internal (seed script only): false = never queue notification email for this run. */
  notify?: boolean;
}

export interface IngestResult {
  status: 200 | 201;
  body: IngestResponse;
}

/**
 * Where the UI shows a run: /app/projects/<project slug>/runs/<run id>. The
 * organisation is not in the path — the workspace is the viewer's active
 * Clerk organisation.
 */
export function runUrl(origin: string, projectSlug: string, runId: string): string {
  return `${origin}/app/projects/${encodeURIComponent(projectSlug)}/runs/${runId}`;
}

async function assertEntitled(auth: TokenAuth): Promise<void> {
  requireCapability(auth.org, 'ingest');
  const max = limitsFor(auth.org).max_projects;
  if (max === null) return;
  // After a downgrade only the oldest `max` projects keep ingesting.
  const allowed = (
    await query<{ id: string }>('SELECT id FROM parity.projects WHERE org_id = $1 ORDER BY created_at, id LIMIT $2', [
      auth.org.id,
      max,
    ])
  ).some((p) => p.id === auth.project.id);
  if (!allowed) {
    throw planRequired('pro', 'This project exceeds the number of projects included in the current plan.', {
      limit: 'max_projects',
    });
  }
}

const SCENARIO_COLUMNS = 18;
const DIFFERENCE_COLUMNS = 7;
const MAX_BATCH_ROWS = 500;

/** Validates and stores a report for the token's project. `raw` is parsed JSON. */
export async function ingestReport(auth: TokenAuth, raw: unknown, options: IngestOptions): Promise<IngestResult> {
  await assertEntitled(auth);
  const { project, org } = auth;

  const rawScenarios = (raw as { scenarios?: unknown } | null)?.scenarios;
  if (Array.isArray(rawScenarios) && rawScenarios.length > config.limits.ingestScenarios) {
    throw tooLarge(`A report may contain at most ${config.limits.ingestScenarios} scenarios`);
  }
  const report = parse(reportSchema, raw, 'Invalid report');
  // Hash of what was sent (before sanitising), so a byte-different resend of the same report matches.
  const bodyHash = sha256Hex(canonicalJson(raw));

  const duplicateOf = async (): Promise<IngestResult | null> => {
    const existing = await maybeOne<{ id: string; body_hash: string }>(
      'SELECT id, body_hash FROM parity.runs WHERE project_id = $1 AND report_run_id = $2',
      [project.id, report.run.id],
    );
    if (!existing) return null;
    if (!safeEqual(existing.body_hash, bodyHash)) {
      throw conflict('run_conflict', 'A different report was already ingested under this run id');
    }
    return {
      status: 200,
      body: { run: { id: existing.id, url: runUrl(options.origin, project.slug, existing.id) }, duplicate: true },
    };
  };
  // Fast path only; the unique constraint below is what makes this race-safe.
  const early = await duplicateOf();
  if (early) return early;

  const seen = new Set<string>();
  for (const scenario of report.scenarios) {
    if (seen.has(scenario.id)) {
      throw new HttpError(400, 'invalid_request', 'Invalid report: scenario ids must be unique within a run');
    }
    seen.add(scenario.id);
  }

  const runId = newId('run');
  const now = options.ingestedAt ?? Date.now();
  const { run, summary, policy } = report;
  const finishedAt = Date.parse(run.finished_at);
  const workflowUrl = run.git?.workflow_run_url;

  // CPU work (sanitise, truncate, pack, encrypt) happens before anything is written.
  const scenarioRows: Param[][] = [];
  const differenceRows: Param[][] = [];
  report.scenarios.forEach((scenario) => {
    sanitizeScenario(scenario);
    truncateScenario(scenario, config.limits.scenarioBytes);
  });
  const prefix = artifactPrefix(org.id, project.id, runId);
  const packed = await packArtifacts(prefix, report.scenarios, config.limits.chunkBytes);
  report.scenarios.forEach((scenario, position) => {
    const rowId = newId('scn');
    let differenceCount = 0;
    const seenDifferences = new Set<string>();
    for (const step of scenario.steps) {
      for (const difference of step.differences) {
        differenceCount++;
        if (seenDifferences.has(difference.id)) continue;
        seenDifferences.add(difference.id);
        differenceRows.push([
          runId,
          scenario.id,
          difference.id,
          step.id,
          difference.kind,
          difference.location,
          difference.path.slice(0, 2000),
        ]);
      }
    }
    const placement = packed.placements[position]!;
    scenarioRows.push([
      rowId,
      runId,
      position,
      scenario.id,
      scenario.name,
      scenario.outcome,
      scenario.reason_code ?? null,
      scenario.source.kind,
      scenario.source.operation ?? null,
      scenario.source.variation ?? null,
      jsonb(scenario.tags),
      differenceCount,
      scenario.mutating,
      Math.round(scenario.duration_ms),
      scenario.steps.length,
      (scenario as Record<string, unknown>).truncated === true,
      placement.chunk_index,
      placement.chunk_offset,
    ]);
  });

  // Payloads go to the blob store FIRST. If that fails nothing else has been
  // written (503, the client retries). If the database step below fails or
  // loses the idempotency race, the chunks are removed again — so a run row
  // never exists without its artifacts.
  await writeArtifacts(packed);
  const discardArtifacts = async () => {
    try {
      await deleteArtifacts(prefix, packed.chunks.length);
    } catch {
      await enqueueBlobPurge(prefix, packed.chunks.length).catch(() => {});
    }
  };

  let emailsQueued = 0;
  let created: boolean;
  try {
    created = await tx(async () => {
    // The idempotency decision: one row per (project_id, report_run_id), decided by the database.
    // A concurrent identical request blocks here until we commit, then inserts nothing.
    const inserted = await exec(
      `INSERT INTO parity.runs (id, project_id, report_run_id, body_hash, verdict, exit_code, total, unchanged, changed,
                                errors, inconclusive, skipped, differences, requests, seed, baseline_url, baseline_revision,
                                candidate_url, candidate_revision, pull_request, repository, ref, workflow_run_url,
                                config_fingerprint, tool_version, started_at, finished_at, duration_ms, cancelled, dry_run,
                                policy, comparison, token_id, created_at, artifact_prefix, chunk_count, artifact_bytes,
                                data_key_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23,
               $24, $25, $26, $27, $28, $29, $30, $31::jsonb, $32::jsonb, $33, $34, $35, $36, $37, $38)
       ON CONFLICT (project_id, report_run_id) DO NOTHING`,
      [
        runId,
        project.id,
        run.id,
        bodyHash,
        policy.verdict,
        policy.exit_code,
        summary.total,
        summary.unchanged,
        summary.changed,
        summary.errors,
        summary.inconclusive,
        summary.skipped,
        summary.differences,
        summary.requests,
        String(run.seed),
        stripUrlCredentials(run.baseline.url),
        run.baseline.revision ?? '',
        stripUrlCredentials(run.candidate.url),
        run.candidate.revision ?? '',
        run.git?.pull_request ?? null,
        run.git?.repository ?? null,
        run.git?.ref ?? null,
        workflowUrl && isHttpUrl(workflowUrl) ? workflowUrl : null,
        run.config_fingerprint,
        run.tool.version,
        Date.parse(run.started_at),
        Number.isNaN(finishedAt) ? null : finishedAt,
        Math.round(run.duration_ms),
        run.cancelled,
        run.dry_run,
        jsonb(policy),
        jsonb(report.comparison),
        auth.tokenId,
        now,
        prefix,
        packed.chunks.length,
        packed.totalBytes,
        packed.keyId,
      ],
    );
    if (inserted === 0) return false;

    for (let i = 0; i < scenarioRows.length; i += MAX_BATCH_ROWS) {
      const slice = scenarioRows.slice(i, i + MAX_BATCH_ROWS);
      await exec(
        `INSERT INTO parity.scenarios (id, run_id, position, scenario_id, name, outcome, reason_code, source_kind,
                                       source_operation, source_variation, tags, difference_count, mutating, duration_ms,
                                       step_count, truncated, chunk_index, chunk_offset)
         VALUES ${valuesClause(slice.length, SCENARIO_COLUMNS, { 10: '::jsonb' })}`,
        slice.flat(),
      );
    }
    for (let i = 0; i < differenceRows.length; i += 1000) {
      const slice = differenceRows.slice(i, i + 1000);
      await exec(
        `INSERT INTO parity.run_differences (run_id, scenario_id, difference_id, step_id, kind, location, path)
         VALUES ${valuesClause(slice.length, DIFFERENCE_COLUMNS)}
         ON CONFLICT DO NOTHING`,
        slice.flat(),
      );
    }
    await recordAudit({
      orgId: org.id,
      projectId: project.id,
      actor: { tokenId: auth.tokenId },
      action: 'ingest.run',
      targetType: 'run',
      targetId: runId,
      metadata: {
        report_run_id: run.id,
        verdict: policy.verdict,
        scenarios: report.scenarios.length,
        pull_request: run.git?.pull_request ?? null,
      },
      ip: options.ip ?? null,
      at: now,
    });
    // Same transaction as the run: a failed run and its notification emails commit together.
    if (policy.verdict === 'fail' && options.notify !== false && can(org, 'run_notifications')) {
      emailsQueued = await enqueueRunFailedEmails({ runId, projectId: project.id, orgId: org.id, origin: options.origin, now });
    }
    return true;
    });
  } catch (err) {
    await discardArtifacts();
    throw err;
  }

  if (!created) {
    await discardArtifacts();
    // Lost the race: the winner has committed, so its row is visible now.
    const winner = await duplicateOf();
    if (winner) return winner;
    throw new HttpError(409, 'run_conflict', 'This run id is being ingested by another request; retry');
  }
  // Never awaited: the response does not wait for email or analytics.
  if (emailsQueued > 0) background('outbox', () => processOutbox({ limit: emailsQueued + 10 }));
  capture('run_ingested', {
    orgId: org.id,
    properties: { project_id: project.id, run_id: runId, verdict: policy.verdict, scenarios: report.scenarios.length },
  });
  return {
    status: 201,
    body: { run: { id: runId, url: runUrl(options.origin, project.slug, runId) }, duplicate: false },
  };
}

// ---- HTTP ------------------------------------------------------------------

/** Authenticated by project token only: no cookies, no Clerk session. */
export async function handleIngest(req: Request): Promise<IngestResult> {
  const ip = clientIp(req);
  const auth = await authenticateToken(bearer(req));
  if (!auth) {
    // Slow down token guessing without affecting valid tokens.
    const guess = takeToken(`ingest:bad:${ip ?? 'unknown'}`, 30, 60_000);
    if (!guess.allowed) throw rateLimited(guess.retryAfter);
    throw unauthorized('A valid project token is required');
  }
  const limit = takeToken(`ingest:token:${auth.tokenId}`, config.limits.ingestPerMinute, 60_000);
  if (!limit.allowed) throw rateLimited(limit.retryAfter);

  const body = await readBody(req, config.limits.ingestBodyBytes);
  const result = await ingestReport(auth, parseJsonBuffer(body), { origin: appOrigin(req), ip });
  if (result.status === 201) {
    // Opportunistic retention, after the response.
    background('retention', () => purgeExpired({ projectId: auth.project.id }));
  }
  return result;
}
