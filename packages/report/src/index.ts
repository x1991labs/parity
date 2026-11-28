/**
 * parity.report/v1 — the contract between the engine and everything else.
 *
 * The Rust engine (crates/parity-engine/src/report.rs) is the producer and the
 * source of truth. This file mirrors it for TypeScript consumers. Reports are
 * redacted by the engine before they are written; consumers must still treat
 * every string in a report as untrusted input.
 */

export const REPORT_SCHEMA = 'parity.report/v1' as const;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** What happened to a scenario or a step. */
export type Outcome =
  /** Behaviour is the same under the configured comparison rules. */
  | 'unchanged'
  /** A behavioural difference was observed. */
  | 'changed'
  /** Infrastructure failure: connection refused, timeout, gateway error. Says nothing about behaviour. */
  | 'error'
  /** The comparison ran but cannot support a verdict (nondeterminism, auth rejected on both sides, …). */
  | 'inconclusive'
  /** Not executed (cancelled, safety guard, dependency failed). */
  | 'skipped';

export type DifferenceKind =
  | 'status_changed'
  | 'header_changed'
  | 'header_added'
  | 'header_removed'
  | 'value_changed'
  | 'type_changed'
  | 'field_added'
  | 'field_removed'
  | 'null_vs_missing'
  | 'element_added'
  | 'element_removed'
  | 'order_changed'
  | 'body_format_changed'
  | 'body_changed'
  | 'assertion_diverged';

export type DifferenceLocation = 'status' | 'header' | 'body' | 'assertion';

export interface Difference {
  /** Stable fingerprint: sha256 over scenario, step, location, path, kind and both values. */
  id: string;
  kind: DifferenceKind;
  location: DifferenceLocation;
  /** JSONPath for body differences, header name for headers, `status` for status. */
  path: string;
  /** Absent when the value does not exist on that side; `null` when it exists and is null. */
  baseline?: Json;
  candidate?: Json;
  /** Deterministic, human-readable explanation. */
  message: string;
  /** Numeric delta (candidate − baseline) when both sides are numbers. */
  delta?: number;
  /** True when a baseline-vs-baseline re-run showed this path varies on its own. */
  nondeterministic?: boolean;
  /** True when the values were removed by redaction rules. */
  redacted?: boolean;
}

export interface RequestRecord {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Json;
  body_text?: string;
}

export interface ResponseRecord {
  status: number;
  headers: Record<string, string>;
  body?: Json;
  body_text?: string;
  body_bytes: number;
  /** Body was larger than report.max_body_bytes and has been omitted from the report. */
  truncated?: boolean;
  duration_ms: number;
}

export type TransportErrorKind =
  | 'connect'
  | 'timeout'
  | 'dns'
  | 'tls'
  | 'protocol'
  | 'too_large'
  | 'cancelled'
  | 'template'
  | 'blocked';

export interface Exchange {
  request?: RequestRecord;
  response?: ResponseRecord;
  error?: { kind: TransportErrorKind; message: string };
}

export interface StepResult {
  id: string;
  name: string;
  phase: 'setup' | 'step' | 'teardown';
  /** False for steps that execute but are not compared (setup, teardown, `compare: false`). */
  compared: boolean;
  outcome: Outcome;
  reason?: string;
  baseline?: Exchange;
  candidate?: Exchange;
  differences: Difference[];
  /** Variables extracted per environment. Contexts are never shared between sides. */
  extracted?: { baseline: Record<string, Json>; candidate: Record<string, Json> };
}

export type ReasonCode =
  | 'baseline_unreachable'
  | 'candidate_unreachable'
  | 'both_unreachable'
  | 'timeout'
  | 'gateway_error'
  | 'auth_rejected'
  | 'rate_limited'
  | 'nondeterministic'
  | 'extraction_failed'
  | 'expectation_unmet'
  | 'response_too_large'
  | 'cancelled'
  | 'mutation_blocked'
  | 'template_error'
  | 'dry_run';

export interface ScenarioSource {
  kind: 'openapi' | 'workflow' | 'request' | 'postman';
  file?: string;
  /** e.g. `POST /orders` */
  operation?: string;
  /** Generated variation, e.g. `missing_required:items`. */
  variation?: string;
}

export interface ScenarioResult {
  id: string;
  name: string;
  description?: string;
  source: ScenarioSource;
  tags: string[];
  outcome: Outcome;
  reason?: string;
  reason_code?: ReasonCode;
  duration_ms: number;
  /** Scenario sends at least one non-safe HTTP method. */
  mutating: boolean;
  /** A mutating scenario that reads state back after its last mutation. */
  state_verified?: boolean;
  steps: StepResult[];
}

export interface EnvironmentInfo {
  name: 'baseline' | 'candidate';
  /** Credentials in the URL are stripped. */
  url: string;
  revision?: string;
}

export interface RunInfo {
  /** `run_` + 24 hex chars. Also the idempotency key for hosted ingestion. */
  id: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  seed: number;
  nonce: string;
  tool: { name: 'parity'; version: string };
  /** sha256 of the effective comparison + generation configuration. */
  config_fingerprint: string;
  cancelled: boolean;
  dry_run: boolean;
  baseline: EnvironmentInfo;
  candidate: EnvironmentInfo;
  git?: {
    repository?: string;
    ref?: string;
    pull_request?: number;
    workflow_run_url?: string;
  };
}

export interface Summary {
  total: number;
  unchanged: number;
  changed: number;
  errors: number;
  inconclusive: number;
  skipped: number;
  differences: number;
  requests: number;
}

export type PolicyAction = 'fail' | 'warn' | 'ignore';

export interface PolicyResult {
  unexpected_changes: PolicyAction;
  environment_errors: PolicyAction;
  inconclusive: PolicyAction;
  verdict: 'pass' | 'fail';
  /** 0 pass · 1 behavioural changes · 2 environment errors · 4 inconclusive or nothing compared · 130 cancelled */
  exit_code: number;
  violations: string[];
  /** Policy outcomes configured as `warn`, plus notes such as skipped scenarios. */
  warnings?: string[];
}

export interface ComparisonConfig {
  status: 'exact' | 'class' | 'ignore';
  body: 'semantic' | 'exact' | 'ignore';
  headers: string[];
  ignore: string[];
  arrays: 'ordered' | 'unordered';
  null_vs_missing: 'distinct' | 'equivalent';
  numeric_tolerance: number;
  [key: string]: Json | undefined;
}

export interface Report {
  schema: typeof REPORT_SCHEMA;
  run: RunInfo;
  summary: Summary;
  policy: PolicyResult;
  comparison: ComparisonConfig;
  scenarios: ScenarioResult[];
}

export const OUTCOMES: Outcome[] = ['changed', 'error', 'inconclusive', 'unchanged', 'skipped'];

export function isReport(value: unknown): value is Report {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { schema?: unknown }).schema === REPORT_SCHEMA &&
    Array.isArray((value as { scenarios?: unknown }).scenarios)
  );
}
