/**
 * Report ingestion (`POST /api/v1/ingest`).
 *
 * Authenticated by a project token; a token can only ever write to its own
 * project. Idempotent on (project_id, report.run.id).
 */
import type { IngestResponse, RunCoverage } from '../lib/api-types.ts';
import { capture } from './adapters/analytics/index.ts';
import { rateLimit } from './adapters/ratelimit/index.ts';
import { ArtifactPacker, artifactPrefix, deleteArtifacts, enqueueBlobPurge, writeArtifacts, type PackedArtifacts } from './artifacts.ts';
import { recordAudit } from './audit.ts';
import { background } from './background.ts';
import { createHash } from 'node:crypto';
import { safeEqual } from './crypto.ts';
import { exec, jsonb, maybeOne, query, tx, valuesClause, type Param } from './db.ts';
import { can, limitsFor, planRequired, requireCapability } from './entitlements.ts';
import { config } from './env.ts';
import { HttpError, badRequest, conflict, rateLimited, tooLarge, unauthorized } from './errors.ts';
import { appOrigin, bearer, clientIp, parse, parseJsonText, readBodyText } from './http.ts';
import { newId } from './ids.ts';
import { dispatchOutbox } from './jobs.ts';
import { enqueueRunFailedEmails } from './outbox.ts';
import { assertIngestEnabled, assertStorageAvailable, isQuotaError, precheckIngest, recordQuotaRefusal, reserveIngest } from './quotas.ts';
import { reportHeadSchema, scenarioSchema, type ParsedReport, type ParsedReportHead } from './report-schema.ts';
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

/** Where the authority of a URL ends inside a text: a separator, white space, or a character a login cannot contain unencoded. */
const AUTHORITY_END = new Set(Array.from('/?#"<>`{}\\^|[]', (c) => c.charCodeAt(0)));

/**
 * Removes the login from every `scheme://login@host` in a text, whatever else the text holds
 * and whether or not a URL parser would accept the address. The login is everything up to the
 * last `@` of the authority, so a password with an unencoded `@` goes too. One pass, linear.
 */
function stripLogins(text: string): string {
  let out = '';
  let copied = 0;
  for (let at = text.indexOf('://'); at !== -1; ) {
    const start = at + 3;
    let end = start;
    let last = -1;
    for (; end < text.length; end += 1) {
      const code = text.charCodeAt(end);
      if (code <= 0x20 || code === 0x7f || AUTHORITY_END.has(code)) break;
      if (code === 0x40) last = end;
    }
    if (last !== -1) {
      out += text.slice(copied, start);
      copied = last + 1;
    }
    at = text.indexOf('://', end);
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/**
 * Removes `user:password@` from a URL, and from every URL quoted inside a longer text (a note,
 * an error message, a redirect). A single address goes through the URL parser, as it always
 * did; whatever that leaves, or refuses to parse, is handled as text.
 */
export function stripUrlCredentials(value: string): string {
  if (!value.includes('@')) return value;
  let out = value;
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      out = url.toString();
    }
  } catch {
    // Not one address: a text that may quote several, or one the parser refuses.
  }
  return out.includes('@') ? stripLogins(out) : out;
}

/** `stripUrlCredentials` on every string inside a JSON value, in place. */
function stripUrlCredentialsDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return stripUrlCredentials(value);
  if (depth > 64 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = stripUrlCredentialsDeep(value[i], depth + 1);
    return value;
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) object[key] = stripUrlCredentialsDeep(object[key], depth + 1);
  return value;
}

/**
 * Member names that mark a value as sensitive, as in the engine
 * (crates/parity-engine/src/redact.rs): compared lower-cased with `-` and `_`
 * removed, as a suffix.
 */
const SENSITIVE_FIELDS = ['password', 'passwd', 'secret', 'token', 'apikey', 'accesskey', 'privatekey', 'authorization', 'cardnumber', 'cvv', 'cvc', 'ssn'];

function isSensitiveField(name: string): boolean {
  const normal = name.replace(/[-_]/g, '').toLowerCase();
  return SENSITIVE_FIELDS.some((field) => normal.endsWith(field));
}

/** Replaces every sensitive member inside a JSON value. Returns whether anything changed. */
function redactMembers(value: unknown, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 64 || value === null || typeof value !== 'object') return { value, changed: false };
  let changed = false;
  if (Array.isArray(value)) {
    const out = value.map((item) => {
      const result = redactMembers(item, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return { value: out, changed };
  }
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveField(key) && member !== null && member !== REDACTED) {
      out[key] = REDACTED;
      changed = true;
    } else {
      const result = redactMembers(member, depth + 1);
      changed ||= result.changed;
      out[key] = result.value;
    }
  }
  return { value: out, changed };
}

/**
 * Values that are credentials by their shape, as in the engine: a private key, a JSON Web
 * Token, the key formats of well-known providers, and whatever follows `Bearer ` or `Basic `.
 * Publishable identifiers (`pk_live_…`) are not secrets and are not matched.
 */
const CREDENTIAL_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /(?<![\w.-])eyJ[A-Za-z0-9_-]{7,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)?/g,
  /(?<![\w.-])(?:github_pat_|gh[pousr]_)[A-Za-z0-9_-]{30,}/g,
  /(?<![\w.-])glpat-[A-Za-z0-9_-]{20,}/g,
  /(?<![\w.-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,}/g,
  /(?<![\w.-])whsec_[A-Za-z0-9_-]{16,}/g,
  /(?<![\w.-])xox[baprs]-[A-Za-z0-9_-]{20,}/g,
  /(?<![\w.-])sk-ant-[A-Za-z0-9_-]{20,}/g,
  /(?<![\w.-])sk-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{32,}/g,
  /(?<![\w.-])npm_[A-Za-z0-9_-]{36,}/g,
  /(?<![\w.-])shpat_[A-Za-z0-9_-]{32,}/g,
  /(?<![\w.-])AIza[A-Za-z0-9_-]{35,}/g,
  /(?<![\w.-])A[KS]IA[A-Z0-9]{16}(?![A-Za-z0-9])/g,
];
const CREDENTIAL_SCHEME = /(?<![A-Za-z0-9])((?:bearer|basic) )[A-Za-z0-9_.~+/=-]{16,}/gi;

export function scrubCredentialShapes(text: string): string {
  if (text.length < 20) return text;
  let out = text.replace(CREDENTIAL_SCHEME, `$1${REDACTED}`);
  for (const shape of CREDENTIAL_SHAPES) out = out.replace(shape, REDACTED);
  return out;
}

/** Scrubs credential-shaped text from every string of a JSON value. Returns whether anything changed. */
function scrubShapes(value: unknown, depth = 0): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const scrubbed = scrubCredentialShapes(value);
    return { value: scrubbed, changed: scrubbed !== value };
  }
  if (depth > 64 || value === null || typeof value !== 'object') return { value, changed: false };
  let changed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const result = scrubShapes(value[i], depth + 1);
      if (result.changed) {
        value[i] = result.value;
        changed = true;
      }
    }
    return { value, changed };
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    const result = scrubShapes(object[key], depth + 1);
    if (result.changed) {
      object[key] = result.value;
      changed = true;
    }
  }
  return { value, changed };
}

/** The last member name of a JSONPath such as `$.account.api_key` or `$['api key']`. */
function lastMember(path: string): string | undefined {
  const match = /(?:\.([A-Za-z_][\w-]*)|\['((?:[^'\\]|\\.)*)'\])(?:\[\d+\])*$/.exec(path);
  return match ? (match[1] ?? match[2]) : undefined;
}

/** The content of an exchange, as opposed to the record of where it went. */
const BODY_MEMBERS = new Set(['body', 'body_text']);

function sanitizeExchange(exchange: Exchange | undefined): void {
  if (!exchange) return;
  if (exchange.request) {
    redactHeaders(exchange.request.headers);
    if (exchange.request.body !== undefined) exchange.request.body = redactMembers(exchange.request.body).value as never;
  }
  if (exchange.response) {
    redactHeaders(exchange.response.headers);
    if (exchange.response.body !== undefined) exchange.response.body = redactMembers(exchange.response.body).value as never;
  }
  // Every address the exchange records, by one rule: the request's URL, the address as the
  // scenario wrote it and what it was resolved through (`written`, `resolved`), a redirect or a
  // referrer among the headers, an error that quotes the address, and any member a newer
  // sender adds. The schema lets unknown members through, so this goes by what a member is
  // not (a body) and never by a list of names: a list is what left `written` out.
  const parts = exchange as Record<string, unknown>;
  for (const name of Object.keys(parts)) {
    const part = parts[name];
    if ((name === 'request' || name === 'response') && part !== null && typeof part === 'object' && !Array.isArray(part)) {
      const record = part as Record<string, unknown>;
      for (const member of Object.keys(record)) {
        if (!BODY_MEMBERS.has(member)) record[member] = stripUrlCredentialsDeep(record[member]);
      }
    } else {
      parts[name] = stripUrlCredentialsDeep(part);
    }
  }
}

/**
 * Defence in depth: the CLI redacts already, the server does it again. A
 * report can come from an older CLI or from anything that holds a project
 * token, so nothing here relies on the sender having done it.
 */
function sanitizeScenario(scenario: Scenario): void {
  for (const step of scenario.steps) {
    sanitizeExchange(step.baseline);
    sanitizeExchange(step.candidate);
    for (const difference of step.differences) {
      const sensitive =
        (difference.location === 'header' && SENSITIVE_HEADERS.has(difference.path.toLowerCase())) ||
        (difference.location === 'body' && isSensitiveField(lastMember(difference.path) ?? ''));
      if (sensitive) {
        if ('baseline' in difference && difference.baseline !== null) difference.baseline = REDACTED;
        if ('candidate' in difference && difference.candidate !== null) difference.candidate = REDACTED;
        delete difference.delta;
        difference.redacted = true;
        difference.message = `\`${difference.path}\` differs (values redacted).`;
        continue;
      }
      let changed = false;
      for (const side of ['baseline', 'candidate'] as const) {
        if (!(side in difference)) continue;
        const result = redactMembers(difference[side]);
        if (result.changed) {
          difference[side] = result.value as never;
          changed = true;
        }
      }
      for (const side of ['baseline', 'candidate'] as const) {
        if (!(side in difference)) continue;
        const result = scrubShapes(difference[side]);
        if (result.changed) {
          difference[side] = result.value as never;
          changed = true;
        }
      }
      // The message was written from the original values and may quote them; it cannot be
      // rebuilt here the way the engine does, so it says less.
      if (changed) difference.message = `\`${difference.path}\` differs (some values redacted).`;
    }
    if (step.extracted) {
      for (const side of ['baseline', 'candidate'] as const) {
        for (const name of Object.keys(step.extracted[side] ?? {})) {
          if (isSensitiveField(name)) step.extracted[side][name] = REDACTED;
        }
      }
    }
  }
  // Last, every remaining string of the scenario: names, URLs, bodies, notes, messages.
  scrubShapes(scenario);
}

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

interface Serialised {
  json: string;
  bytes: number;
  truncated: boolean;
}

/**
 * Serialises a scenario for storage, bringing an over-limit one under the
 * per-scenario limit by removing the heaviest parts first. The common case
 * (within the limit) costs exactly one `JSON.stringify`.
 */
function serialiseScenario(scenario: Scenario, limit: number): Serialised {
  let json = JSON.stringify(scenario);
  let bytes = Buffer.byteLength(json);
  if (bytes <= limit) return { json, bytes, truncated: false };
  const fits = (): boolean => {
    json = JSON.stringify(scenario);
    bytes = Buffer.byteLength(json);
    return bytes <= limit;
  };
  (scenario as Record<string, unknown>).truncated = true;
  for (const step of scenario.steps) {
    stripBodies(step.baseline);
    stripBodies(step.candidate);
  }
  if (fits()) return { json, bytes, truncated: true };
  for (const step of scenario.steps) {
    delete step.extracted;
    for (const difference of step.differences) {
      delete difference.baseline;
      delete difference.candidate;
    }
  }
  if (fits()) return { json, bytes, truncated: true };
  for (const step of scenario.steps) {
    delete step.baseline;
    delete step.candidate;
  }
  if (fits()) return { json, bytes, truncated: true };
  throw new HttpError(413, 'scenario_too_large', 'A scenario exceeds the size limit even without payloads');
}

/** Deterministic JSON so the idempotency hash ignores key order and whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) out += (i === 0 ? '' : ',') + canonicalJson(value[i]);
    return `${out}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  let out = '{';
  let first = true;
  for (const key of keys) {
    const item = obj[key];
    if (item === undefined) continue;
    out += `${first ? '' : ','}${JSON.stringify(key)}:${canonicalJson(item)}`;
    first = false;
  }
  return `${out}}`;
}

/**
 * sha256 of the report as it was sent (before sanitising), independent of key
 * order and whitespace. Fed one scenario at a time, so the canonical form of a
 * large report never exists as one string. `raw` must be a JSON object whose
 * `scenarios` is an array.
 */
export function reportBodyHash(raw: Record<string, unknown>, scenarios: unknown[]): string {
  const hash = createHash('sha256');
  hash.update(canonicalJson({ ...raw, scenarios: undefined }));
  for (const scenario of scenarios) {
    hash.update('\n');
    hash.update(canonicalJson(scenario));
  }
  return hash.digest('hex');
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
  /**
   * The caller will not use `raw` again: each raw scenario is released (set to
   * null in `raw.scenarios`) as soon as it has been validated. The HTTP path
   * sets this; callers that keep their report object must not.
   */
  consume?: boolean;
  /** Called at the end of each phase with its name (measurement only; see PARITY_INGEST_TIMING). */
  mark?: (phase: string) => void;
}

export interface IngestResult {
  status: 200 | 201;
  body: IngestResponse;
  /** Wall-clock milliseconds per phase, only with PARITY_INGEST_TIMING=1 (sent as `Server-Timing`). */
  timing?: [phase: string, ms: number][];
}

/**
 * Where the UI shows a run: /app/projects/<project slug>/runs/<run id>. The
 * organisation is not in the path — the workspace is the viewer's active
 * Clerk organisation.
 */
/**
 * What the run showed, for the run row: how the unchanged scenarios break down, whether the
 * starting state was the same, and how much of the responses this copy carries. The breakdown
 * is kept only when it adds up to `unchanged`; a sender cannot make a run look better
 * exercised than its own total says.
 */
export function runCoverage(report: {
  run: { shared?: 'full' | 'differences' | 'outline' };
  summary: { unchanged: number; matched?: { success: number; expected_error: number; unsettled_error?: number; unexpected_error: number } };
  state?: { status: string; message?: string };
}): RunCoverage | null {
  const coverage: RunCoverage = {};
  const m = report.summary.matched;
  if (m) {
    const matched = { success: m.success, expected_error: m.expected_error, unsettled_error: m.unsettled_error ?? 0, unexpected_error: m.unexpected_error };
    if (matched.success + matched.expected_error + matched.unsettled_error + matched.unexpected_error === report.summary.unchanged) coverage.matched = matched;
  }
  if (report.state) coverage.state = { status: report.state.status as never, ...(report.state.message ? { message: scrubCredentialShapes(report.state.message) } : {}) };
  if (report.run.shared) coverage.shared = report.run.shared;
  return Object.keys(coverage).length > 0 ? coverage : null;
}

export function runUrl(origin: string, projectSlug: string, runId: string): string {
  return `${origin}/app/projects/${encodeURIComponent(projectSlug)}/runs/${runId}`;
}

/**
 * Who a report is stored for. An upload names its project token; a managed run's report
 * comes from the executor and has none (`tokenId: null`).
 */
export type IngestAuth = Omit<TokenAuth, 'tokenId'> & { tokenId: string | null };

async function assertEntitled(auth: IngestAuth): Promise<void> {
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

/**
 * Validates and stores a report for the token's project. `raw` is parsed JSON.
 *
 * Built to stay inside a Workers isolate (128 MB, bounded CPU) for the largest
 * accepted report:
 *   - the report head is validated on its own and every scenario separately,
 *     so there is never a second full object graph of the report;
 *   - each scenario is serialised exactly once, and that string is what gets
 *     compressed, encrypted and measured;
 *   - with `consume`, each raw scenario is released as soon as it is validated.
 */
export async function ingestReport(auth: IngestAuth, raw: unknown, options: IngestOptions): Promise<IngestResult> {
  try {
    return await ingestParsedReport(auth, raw, options);
  } catch (err) {
    // JSON nested deeper than the stack: a property of the input, not a server fault.
    if (err instanceof RangeError) throw badRequest('Invalid report: it is nested too deeply');
    if (isQuotaError(err)) {
      await recordQuotaRefusal(err, { orgId: auth.org.id, projectId: auth.project.id, actor: { tokenId: auth.tokenId }, ip: options.ip ?? null });
    }
    throw err;
  }
}

/** The validated report without its scenarios, the raw scenarios, and the idempotency hash. */
export interface ReportHead {
  report: ParsedReportHead;
  rawScenarios: unknown[];
  bodyHash: string;
}

/** CPU only. Validates everything except the scenarios and hashes the report as it was sent. */
export function readReportHead(raw: unknown): ReportHead {
  const rawObject = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const rawScenarios = rawObject && Array.isArray(rawObject.scenarios) ? (rawObject.scenarios as unknown[]) : null;
  if (rawScenarios && rawScenarios.length > config.limits.ingestScenarios) {
    throw tooLarge(`A report may contain at most ${config.limits.ingestScenarios} scenarios`);
  }
  // Everything except the scenarios (a shallow copy: the scenarios are validated one by one later).
  const report = parse(reportHeadSchema, rawObject && rawScenarios ? { ...rawObject, scenarios: [] } : raw, 'Invalid report');
  if (!rawObject || !rawScenarios) throw badRequest('Invalid report'); // unreachable: the schema rejects these shapes
  // Hash of what was sent (before sanitising), so a byte-different resend of the same report matches.
  return { report, rawScenarios, bodyHash: reportBodyHash(rawObject, rawScenarios) };
}

export interface PreparedScenarios {
  packed: PackedArtifacts;
  /** One parameter row per scenario for parity.scenarios (SCENARIO_COLUMNS wide). */
  scenarioRows: Param[][];
  /** One parameter row per distinct difference for parity.run_differences. */
  differenceRows: Param[][];
}

/**
 * CPU only; nothing is written. Validates, sanitises, truncates and packs the
 * scenarios one at a time: after its turn only a scenario's light row and its
 * place in an encrypted chunk remain. With `consume`, each raw scenario is
 * released (set to null in `rawScenarios`) as soon as it has been validated.
 */
export async function prepareScenarios(rawScenarios: unknown[], target: { runId: string; prefix: string; consume?: boolean }): Promise<PreparedScenarios> {
  const { runId } = target;
  const scenarioRows: Param[][] = [];
  const differenceRows: Param[][] = [];
  const seen = new Set<string>();
  const packer = new ArtifactPacker(target.prefix, config.limits.chunkBytes);
  const scenarioLimit = config.limits.scenarioBytes;
  for (let position = 0; position < rawScenarios.length; position++) {
    const scenario = parseScenario(rawScenarios[position], position);
    if (target.consume) rawScenarios[position] = null;
    if (seen.has(scenario.id)) {
      throw new HttpError(400, 'invalid_request', 'Invalid report: scenario ids must be unique within a run');
    }
    seen.add(scenario.id);
    sanitizeScenario(scenario);
    const stored = serialiseScenario(scenario, scenarioLimit);
    await packer.add(stored.json, stored.bytes);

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
    scenarioRows.push([
      newId('scn'),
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
      stored.truncated,
      0, // chunk_index, set below
      0, // chunk_offset, set below
    ]);
  }
  const packed = await packer.finish();
  scenarioRows.forEach((row, position) => {
    const placement = packed.placements[position]!;
    row[SCENARIO_COLUMNS - 2] = placement.chunk_index;
    row[SCENARIO_COLUMNS - 1] = placement.chunk_offset;
  });
  return { packed, scenarioRows, differenceRows };
}

async function ingestParsedReport(auth: IngestAuth, raw: unknown, options: IngestOptions): Promise<IngestResult> {
  await assertEntitled(auth);
  const { project, org } = auth;
  const mark = options.mark ?? (() => {});

  const { report, rawScenarios, bodyHash } = readReportHead(raw);
  mark('hash');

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

  const runId = newId('run');
  const now = options.ingestedAt ?? Date.now();
  const { run, summary, policy } = report;
  const finishedAt = Date.parse(run.finished_at);
  const workflowUrl = run.git?.workflow_run_url;

  // CPU work (validate, sanitise, truncate, pack, encrypt) happens before anything is written.
  const prefix = artifactPrefix(org.id, project.id, runId);
  const scenarioCount = rawScenarios.length;
  const { packed, scenarioRows, differenceRows } = await prepareScenarios(rawScenarios, { runId, prefix, consume: options.consume });
  mark('pack');

  // Refuse before anything is written when this upload would pass the storage quota.
  await assertStorageAvailable(org, { bytes: packed.totalBytes, scenarios: scenarioCount });

  // Payloads go to the blob store FIRST. If that fails nothing else has been
  // written (503, the client retries). If the database step below fails or
  // loses the idempotency race, the chunks are removed again — so a run row
  // never exists without its artifacts.
  await writeArtifacts(packed);
  mark('store');
  const discardArtifacts = async () => {
    try {
      await deleteArtifacts(prefix, packed.chunks.length);
    } catch {
      await enqueueBlobPurge(prefix, packed.chunks.length).catch(() => {});
    }
  };

  let emailIds: string[] = [];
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
                                data_key_id, org_id, scenario_rows, coverage)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23,
               $24, $25, $26, $27, $28, $29, $30, $31::jsonb, $32::jsonb, $33, $34, $35, $36, $37, $38, $39, $40,
               $41::jsonb)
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
        org.id,
        scenarioCount,
        jsonb(runCoverage(report)),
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
        scenarios: scenarioCount,
        artifact_bytes: packed.totalBytes,
        pull_request: run.git?.pull_request ?? null,
      },
      ip: options.ip ?? null,
      at: now,
    });
    // Same transaction as the run: a failed run and its notification emails commit together.
    if (policy.verdict === 'fail' && options.notify !== false && can(org, 'run_notifications')) {
      emailIds = await enqueueRunFailedEmails({ runId, projectId: project.id, orgId: org.id, origin: options.origin, now });
    }
    // Last, so the shared counters are locked only until the commit. Throws `quota_exceeded`,
    // which rolls back everything above; quota windows follow the real clock, never `ingestedAt`.
    await reserveIngest(org);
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
  // The response never waits for email delivery or analytics: a queue message
  // on Workers, a background task elsewhere.
  mark('db');
  if (emailIds.length > 0) await dispatchOutbox(emailIds);
  capture('run_ingested', {
    orgId: org.id,
    properties: { project_id: project.id, run_id: runId, verdict: policy.verdict, scenarios: scenarioCount },
  });
  return {
    status: 201,
    body: { run: { id: runId, url: runUrl(options.origin, project.slug, runId) }, duplicate: false },
  };
}

/** Validates one scenario; issue paths read as they would for the whole report (`scenarios.3.id`). */
function parseScenario(value: unknown, position: number): Scenario {
  const result = scenarioSchema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.slice(0, 20).map((issue) => ({
    path: ['scenarios', position, ...issue.path].map(String).join('.'),
    // Messages describe the expectation; they never include the offending value.
    message: issue.message.slice(0, 200),
  }));
  const first = issues[0];
  throw badRequest(first ? `Invalid report: ${first.path}: ${first.message}` : 'Invalid report', { issues });
}

// ---- HTTP ------------------------------------------------------------------

/** Authenticated by project token only: no cookies, no Clerk session. */
export async function handleIngest(req: Request): Promise<IngestResult> {
  // The kill switch answers before any database or body work.
  assertIngestEnabled();
  const ip = clientIp(req);
  const auth = await authenticateToken(bearer(req));
  if (!auth) {
    // Slow down token guessing without affecting valid tokens.
    const guess = await rateLimit({ limiter: 'auth', key: `ingest:${ip ?? 'unknown'}`, capacity: 30, perMs: 60_000 });
    if (!guess.allowed) throw rateLimited(guess.retryAfter);
    throw unauthorized('A valid project token is required');
  }
  const limit = await rateLimit({ limiter: 'ingest', key: `token:${auth.tokenId}`, capacity: config.limits.ingestPerMinute, perMs: 60_000 });
  if (!limit.allowed) throw rateLimited(limit.retryAfter);

  // Exhausted quotas are refused here, before the body is read or parsed.
  try {
    await precheckIngest(auth.org);
  } catch (err) {
    if (isQuotaError(err)) {
      await recordQuotaRefusal(err, { orgId: auth.org.id, projectId: auth.project.id, actor: { tokenId: auth.tokenId }, ip });
    }
    throw err;
  }

  // Phase timing for measurements (PARITY_INGEST_TIMING=1). On deployed Workers the clock only
  // advances at I/O, so CPU-only phases read as 0 there; locally they are real.
  const timing: [string, number][] | null = process.env.PARITY_INGEST_TIMING === '1' ? [] : null;
  let last = timing ? performance.now() : 0;
  const mark = (phase: string): void => {
    if (!timing) return;
    const now = performance.now();
    timing.push([phase, Math.round((now - last) * 10) / 10]);
    last = now;
  };
  mark('auth');
  const body = await readBodyText(req, config.limits.ingestBodyBytes);
  mark('read');
  // The text is released before the report is processed: only the parsed value stays reachable.
  const raw = parseJsonText(body.text);
  body.text = '';
  mark('parse');
  const result = await ingestReport(auth, raw, { origin: appOrigin(req), ip, consume: true, mark });
  if (timing) result.timing = timing;
  if (result.status === 201) {
    // Opportunistic retention, after the response.
    background('retention', () => purgeExpired({ projectId: auth.project.id }));
  }
  return result;
}
