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
  /** The body and headers were recorded locally and left out of the uploaded copy. */
  withheld?: boolean;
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
  /** The statuses the step's author named with `expect` as the behaviour under test. Absent when none. */
  expected_status?: number[];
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
  | 'dry_run'
  /** One environment rejected the credentials and the other did not. */
  | 'credentials_rejected'
  /** The environments did not start from the same state, so nothing was compared. */
  | 'state_differs'
  | 'state_preparation_failed'
  /**
   * A compared step was answered with a success status and something other than what the
   * operation gives: a web page where an API answer is expected, no content or content that is not
   * JSON where JSON is promised. By both environments, or by one where the step's own `compare`
   * rules leave out what differs. A status the step names with `expect` does not change this.
   */
  | 'not_the_operation'
  /** No step of the scenario is compared. */
  | 'nothing_compared'
  /** Baseline and candidate are one and the same environment. */
  | 'same_environment';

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
  /** For an unchanged scenario: what the two environments agreed on. Absent in reports from older CLIs. */
  matched?: Matched;
  /**
   * For a scenario matched on a success: it is one only because a step's `expect` names the status
   * both environments answered with (a redirect, an answer without content). What matched is what
   * its author declared, and not the substance of an operation. Written when true.
   */
  on_named_status?: boolean;
  /** For a scenario with differences: whether they were checked against the baseline's own variation. */
  noise_check?: NoiseCheck;
  steps: StepResult[];
}

/**
 * What an unchanged scenario showed. Two identical error responses are equal,
 * but they are not evidence that the behaviour behind them is the same.
 */
export type Matched =
  /**
   * Both environments gave the answer the operation promises (its content, or none where none is),
   * and the two are equal. Or the answer the step's `expect` names where the status is all that
   * names it (a redirect, an answer without content): the scenario then has `on_named_status`.
   */
  | 'success'
  /** Both returned the same error, and an error is what the scenario asked for. */
  | 'expected_error'
  /** Both returned the same client error for an edge case whose validity the source does not settle. */
  | 'unsettled_error'
  /** Both returned the same error where the request was meant to work: not exercised. */
  | 'unexpected_error'
  /** Both redirected to the same place, and nothing names a redirect as the operation's answer: not exercised. */
  | 'redirect'
  /**
   * Both answered with the same status and nothing else was compared (`HEAD`, an empty answer
   * nothing declares, a body the step's `compare` rules leave out, 304). Never a success, whether
   * or not the step names the status.
   */
  | 'status_only';

export type NoiseCheck = 'checked' | 'not_run_mutating' | 'failed' | 'off';

export type StateStatus = 'not_needed' | 'prepared' | 'equivalent' | 'differs' | 'failed' | 'not_verified';

/** Whether the two environments started from the same state. */
export interface StateReport {
  status: StateStatus;
  message?: string;
  steps?: Array<{ phase: 'reset' | 'seed' | 'verify'; name: string; baseline?: string; candidate?: string; ok: boolean }>;
  /** Where the `verify` probes differ. */
  differences?: Difference[];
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
  /** Set on a copy reduced before upload: what of the environments' responses it carries. */
  shared?: 'full' | 'differences' | 'outline';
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
  /**
   * How the unchanged scenarios break down; `unchanged` is their sum. Absent in reports from older
   * CLIs. `redirect` and `status_only` are written only when they are not zero.
   */
  matched?: { success: number; expected_error: number; unsettled_error?: number; unexpected_error: number; redirect?: number; status_only?: number };
  /**
   * Unchanged scenarios in which a compared step answered with a status its `expect` names,
   * matched on a success, on an expected error or on that status alone. A run in which nothing
   * matched on a substantive success can pass only on these, and does not when a request that was
   * meant to work got the same error or redirect from both environments. Naming a status says
   * nothing about content: a page under a named status is `not_the_operation`, and is not counted
   * here. Written when not zero.
   */
  declared?: number;
  /**
   * Of `matched.success`, the scenarios that are a success only because a step's `expect` names
   * the status that was answered (`on_named_status` on the scenario). They are among `declared`;
   * the rest are the substantive successes. Written when not zero.
   */
  success_on_named_status?: number;
}

export type PolicyAction = 'fail' | 'warn' | 'ignore';

export interface PolicyResult {
  unexpected_changes: PolicyAction;
  environment_errors: PolicyAction;
  inconclusive: PolicyAction;
  /** Scenarios in which both environments returned the same undeclared error. */
  unexpected_errors?: PolicyAction;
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
  state?: StateReport;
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
