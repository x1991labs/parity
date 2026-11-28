/**
 * Validation of `parity.report/v1` documents received from CI.
 *
 * Strict about structure and the fields the server relies on; tolerant of
 * unknown extra fields (loose objects) and of new enum members the engine may
 * add for kinds/reason codes. Every string is untrusted and length-bounded.
 */
import { z } from 'zod';

export const REPORT_SCHEMA_ID = 'parity.report/v1';

const str = (max: number) => z.string().max(max);
const ident = z.string().min(1).max(300);
/** Machine tokens such as `value_changed`, `auth_rejected`. */
const token = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, 'must be a short identifier');
const count = z.number().int().min(0).max(1_000_000_000);
const millis = z.number().min(0).max(1e12);
const outcome = z.enum(['unchanged', 'changed', 'error', 'inconclusive', 'skipped']);
const action = z.enum(['fail', 'warn', 'ignore']);
const timestamp = z
  .string()
  .max(64)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO 8601 timestamp');
const headers = z.record(str(256), str(16_384));
const json = z.unknown();

const difference = z.looseObject({
  id: z.string().min(1).max(200),
  kind: token,
  location: z.enum(['status', 'header', 'body', 'assertion']),
  path: str(2000),
  baseline: json.optional(),
  candidate: json.optional(),
  message: str(4000),
  delta: z.number().optional(),
  nondeterministic: z.boolean().optional(),
  redacted: z.boolean().optional(),
});

const request = z.looseObject({
  method: str(16),
  url: str(8192),
  headers,
  body: json.optional(),
  body_text: z.string().optional(),
});

const response = z.looseObject({
  status: z.number().int().min(0).max(999),
  headers,
  body: json.optional(),
  body_text: z.string().optional(),
  body_bytes: z.number().min(0),
  truncated: z.boolean().optional(),
  duration_ms: millis,
});

const exchange = z.looseObject({
  request: request.optional(),
  response: response.optional(),
  error: z.looseObject({ kind: token, message: str(4000) }).optional(),
});

const step = z.looseObject({
  id: ident,
  name: str(500),
  phase: z.enum(['setup', 'step', 'teardown']),
  compared: z.boolean(),
  outcome,
  reason: str(4000).optional(),
  baseline: exchange.optional(),
  candidate: exchange.optional(),
  differences: z.array(difference).max(10_000),
  extracted: z
    .looseObject({ baseline: z.record(str(256), json), candidate: z.record(str(256), json) })
    .optional(),
});

/** One element of `scenarios`. Exported so ingestion can validate (and release) scenarios one at a time. */
export const scenarioSchema = z.looseObject({
  id: ident,
  name: str(500),
  description: str(4000).optional(),
  source: z.looseObject({
    kind: token,
    file: str(1000).optional(),
    operation: str(500).optional(),
    variation: str(500).optional(),
  }),
  tags: z.array(str(100)).max(100),
  outcome,
  reason: str(4000).optional(),
  reason_code: token.optional(),
  duration_ms: millis,
  mutating: z.boolean(),
  state_verified: z.boolean().optional(),
  steps: z.array(step).max(1000),
});

const environment = z.looseObject({
  name: z.enum(['baseline', 'candidate']),
  url: str(2048),
  revision: str(200).optional(),
});

export const reportSchema = z.looseObject({
  schema: z.literal(REPORT_SCHEMA_ID),
  run: z.looseObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/, 'must be a run id'),
    started_at: timestamp,
    finished_at: timestamp,
    duration_ms: millis,
    seed: z.number(),
    nonce: str(200),
    tool: z.looseObject({ name: str(64), version: str(64) }),
    config_fingerprint: z.string().min(1).max(200),
    cancelled: z.boolean(),
    dry_run: z.boolean(),
    baseline: environment,
    candidate: environment,
    shared: z.enum(['full', 'differences', 'outline']).optional(),
    git: z
      .looseObject({
        repository: str(300).optional(),
        ref: str(300).optional(),
        pull_request: z.number().int().min(0).max(2_147_483_647).optional(),
        workflow_run_url: str(1000).optional(),
      })
      .optional(),
  }),
  summary: z.looseObject({
    total: count,
    unchanged: count,
    changed: count,
    errors: count,
    inconclusive: count,
    skipped: count,
    differences: count,
    requests: count,
    matched: z
      .looseObject({ success: count, expected_error: count, unsettled_error: count.optional(), unexpected_error: count })
      .optional(),
  }),
  state: z
    .looseObject({
      status: z.enum(['not_needed', 'prepared', 'equivalent', 'differs', 'failed', 'not_verified']),
      message: str(2000).optional(),
    })
    .optional(),
  policy: z.looseObject({
    unexpected_changes: action,
    environment_errors: action,
    inconclusive: action,
    verdict: z.enum(['pass', 'fail']),
    exit_code: z.number().int().min(0).max(255),
    violations: z.array(str(2000)).max(1000),
  }),
  comparison: z.looseObject({
    status: token,
    body: token,
    headers: z.array(str(256)).max(1000),
    ignore: z.array(str(2000)).max(10_000),
    arrays: token,
    null_vs_missing: token,
    numeric_tolerance: z.number(),
  }),
  scenarios: z.array(scenarioSchema),
});

export type ParsedReport = z.infer<typeof reportSchema>;
export type ParsedScenario = z.infer<typeof scenarioSchema>;

/**
 * Everything except the scenarios themselves: `scenarios` only has to be an
 * array here. Ingestion validates this first, then each scenario with
 * `scenarioSchema`, so it never holds a second full copy of a large report.
 */
export const reportHeadSchema = reportSchema.extend({ scenarios: z.array(z.unknown()) });
export type ParsedReportHead = z.infer<typeof reportHeadSchema>;
