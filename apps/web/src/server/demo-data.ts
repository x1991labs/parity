/**
 * Synthetic `parity.report/v1` documents for the seed script, used when
 * `apps/web/fixtures/reports/` has no real reports. Everything here is made
 * up: a small shop API compared across three pull requests.
 */
import { createHash } from 'node:crypto';
import type { Difference, Exchange, Json, Outcome, Report, ScenarioResult, StepResult } from '@x1991/parity-report';

const BASELINE_URL = 'https://shop-api.staging.example.com';
const hex = (input: string, length: number): string => createHash('sha256').update(input).digest('hex').slice(0, length);

interface StepSpec {
  id: string;
  method: string;
  path: string;
  status?: number;
  body?: Json;
  requestBody?: Json;
  phase?: StepResult['phase'];
  extracted?: Record<string, Json>;
}

interface ScenarioSpec {
  id: string;
  name: string;
  kind: 'openapi' | 'workflow';
  operation?: string;
  variation?: string;
  file: string;
  tags: string[];
  steps: StepSpec[];
}

const get = (id: string, path: string, body: Json): StepSpec => ({ id, method: 'GET', path, body });

const CATALOGUE: ScenarioSpec[] = [
  { id: 'openapi:GET /products:default', name: 'List products', kind: 'openapi', operation: 'GET /products', file: 'openapi.yaml', tags: ['catalog'], steps: [get('request', '/products?limit=3', { items: [{ id: 'p_1', name: 'Mug', price: 1200 }, { id: 'p_2', name: 'Tote', price: 1800 }], next: null })] },
  { id: 'openapi:GET /products:limit_max', name: 'List products · limit=100', kind: 'openapi', operation: 'GET /products', variation: 'boundary:limit=100', file: 'openapi.yaml', tags: ['catalog'], steps: [get('request', '/products?limit=100', { items: [{ id: 'p_1', name: 'Mug', price: 1200 }], next: null })] },
  { id: 'openapi:GET /products/{id}:default', name: 'Get product', kind: 'openapi', operation: 'GET /products/{id}', file: 'openapi.yaml', tags: ['catalog'], steps: [get('request', '/products/p_1', { id: 'p_1', name: 'Mug', price: 1200, currency: 'USD', stock: 14 })] },
  { id: 'openapi:GET /products/{id}:not_found', name: 'Get product · unknown id', kind: 'openapi', operation: 'GET /products/{id}', variation: 'not_found', file: 'openapi.yaml', tags: ['catalog', 'errors'], steps: [{ id: 'request', method: 'GET', path: '/products/p_missing', status: 404, body: { error: { code: 'not_found', message: 'No such product' } } }] },
  { id: 'openapi:POST /carts:default', name: 'Create cart', kind: 'openapi', operation: 'POST /carts', file: 'openapi.yaml', tags: ['cart'], steps: [{ id: 'request', method: 'POST', path: '/carts', status: 201, requestBody: { currency: 'USD' }, body: { id: 'c_1', items: [], total: 0, currency: 'USD' } }] },
  { id: 'openapi:POST /carts:missing_required:currency', name: 'Create cart · missing currency', kind: 'openapi', operation: 'POST /carts', variation: 'missing_required:currency', file: 'openapi.yaml', tags: ['cart', 'errors'], steps: [{ id: 'request', method: 'POST', path: '/carts', status: 422, requestBody: {}, body: { error: { code: 'validation_failed', fields: ['currency'] } } }] },
  { id: 'openapi:GET /orders:default', name: 'List orders', kind: 'openapi', operation: 'GET /orders', file: 'openapi.yaml', tags: ['orders'], steps: [get('request', '/orders', { items: [{ id: 'o_9', status: 'paid', total: 3000 }], next: null })] },
  { id: 'openapi:GET /orders/{id}:default', name: 'Get order', kind: 'openapi', operation: 'GET /orders/{id}', file: 'openapi.yaml', tags: ['orders'], steps: [get('request', '/orders/o_9', { id: 'o_9', status: 'paid', total: 3000, tax: 240, currency: 'USD', lines: [{ sku: 'p_1', qty: 2 }] })] },
  { id: 'openapi:GET /health:default', name: 'Health check', kind: 'openapi', operation: 'GET /health', file: 'openapi.yaml', tags: ['ops'], steps: [get('request', '/health', { status: 'ok' })] },
  { id: 'openapi:GET /shipping/rates:default', name: 'Shipping rates', kind: 'openapi', operation: 'GET /shipping/rates', file: 'openapi.yaml', tags: ['shipping'], steps: [get('request', '/shipping/rates?country=DE', { rates: [{ carrier: 'dhl', amount: 590 }, { carrier: 'ups', amount: 890 }] })] },
  {
    id: 'workflow:checkout', name: 'Checkout: cart → item → order → read back', kind: 'workflow', file: 'workflows/checkout.yaml', tags: ['checkout', 'workflow'],
    steps: [
      { id: 'create-cart', method: 'POST', path: '/carts', status: 201, requestBody: { currency: 'USD' }, body: { id: 'c_7', items: [], total: 0 }, extracted: { cart_id: 'c_7' } },
      { id: 'add-item', method: 'POST', path: '/carts/c_7/items', status: 200, requestBody: { sku: 'p_1', qty: 2 }, body: { id: 'c_7', items: [{ sku: 'p_1', qty: 2, price: 1200 }], total: 2400 } },
      { id: 'place-order', method: 'POST', path: '/orders', status: 201, requestBody: { cart_id: 'c_7' }, body: { id: 'o_21', status: 'pending', total: 2400, tax: 192 }, extracted: { order_id: 'o_21' } },
      get('read-order', '/orders/o_21', { id: 'o_21', status: 'pending', total: 2400, tax: 192, lines: [{ sku: 'p_1', qty: 2 }] }),
    ],
  },
  {
    id: 'workflow:refund', name: 'Refund: pay → refund → read back', kind: 'workflow', file: 'workflows/refund.yaml', tags: ['payments', 'workflow'],
    steps: [
      { id: 'seed-order', method: 'POST', path: '/test/orders', status: 201, phase: 'setup', requestBody: { total: 3000 }, body: { id: 'o_30' }, extracted: { order_id: 'o_30' } },
      { id: 'pay', method: 'POST', path: '/orders/o_30/pay', status: 200, requestBody: { method: 'card' }, body: { id: 'o_30', status: 'paid' } },
      { id: 'refund', method: 'POST', path: '/orders/o_30/refunds', status: 201, requestBody: { amount: 1000 }, body: { id: 'r_4', amount: 1000, status: 'succeeded' } },
      get('read-order', '/orders/o_30', { id: 'o_30', status: 'partially_refunded', refunded: 1000 }),
      { id: 'cleanup', method: 'DELETE', path: '/test/orders/o_30', status: 204, phase: 'teardown' },
    ],
  },
  {
    id: 'workflow:inventory', name: 'Inventory: reserve → release', kind: 'workflow', file: 'workflows/inventory.yaml', tags: ['inventory', 'workflow'],
    steps: [
      { id: 'reserve', method: 'POST', path: '/inventory/p_1/reservations', status: 201, requestBody: { qty: 1 }, body: { id: 'rsv_2', qty: 1 }, extracted: { reservation_id: 'rsv_2' } },
      get('read-stock', '/products/p_1', { id: 'p_1', stock: 13 }),
      { id: 'release', method: 'DELETE', path: '/inventory/p_1/reservations/rsv_2', status: 204 },
    ],
  },
];

/** A change the candidate makes to one step of one scenario. */
interface Change {
  scenario: string;
  step: string;
  kind: Difference['kind'];
  location: Difference['location'];
  path: string;
  baseline?: Json;
  candidate?: Json;
  message: string;
  nondeterministic?: boolean;
}

type Trouble = { scenario: string; outcome: Exclude<Outcome, 'changed' | 'unchanged'>; reason_code: NonNullable<ScenarioResult['reason_code']>; reason: string };

const TAX: Change = { scenario: 'openapi:GET /orders/{id}:default', step: 'request', kind: 'value_changed', location: 'body', path: '$.tax', baseline: 240, candidate: 285, message: 'value changed: 240 → 285 (+45)' };
const TAX_FLOW: Change = { scenario: 'workflow:checkout', step: 'place-order', kind: 'value_changed', location: 'body', path: '$.tax', baseline: 192, candidate: 228, message: 'value changed: 192 → 228 (+36)' };
const TAX_READ: Change = { scenario: 'workflow:checkout', step: 'read-order', kind: 'value_changed', location: 'body', path: '$.tax', baseline: 192, candidate: 228, message: 'value changed: 192 → 228 (+36)' };
const STATUS_404: Change = { scenario: 'openapi:GET /products/{id}:not_found', step: 'request', kind: 'status_changed', location: 'status', path: 'status', baseline: 404, candidate: 500, message: 'status changed: 404 → 500' };
const PRICE_TYPE: Change = { scenario: 'openapi:GET /products:default', step: 'request', kind: 'type_changed', location: 'body', path: '$.items[0].price', baseline: 1200, candidate: '12.00', message: 'type changed: number → string' };
const NEXT_MISSING: Change = { scenario: 'openapi:GET /orders:default', step: 'request', kind: 'null_vs_missing', location: 'body', path: '$.next', baseline: null, message: 'null on baseline, missing on candidate' };
const CURRENCY_ADDED: Change = { scenario: 'openapi:GET /shipping/rates:default', step: 'request', kind: 'field_added', location: 'body', path: '$.rates[0].currency', candidate: 'EUR', message: 'field added on candidate' };
const CACHE_HEADER: Change = { scenario: 'openapi:GET /products/{id}:default', step: 'request', kind: 'header_changed', location: 'header', path: 'cache-control', baseline: 'max-age=60', candidate: 'no-store', message: 'header changed' };
const STOCK_FLAKY: Change = { scenario: 'workflow:inventory', step: 'read-stock', kind: 'value_changed', location: 'body', path: '$.stock', baseline: 13, candidate: 12, message: 'value changed: 13 → 12 (−1); also varies between baseline runs', nondeterministic: true };

interface RunSpec {
  key: string;
  hoursAgo: number;
  pullRequest: number;
  candidateRevision: string;
  changes: Change[];
  troubles?: Trouble[];
}

const MAIN = hex('main', 40);
const RUNS: RunSpec[] = [
  { key: 'pr128-1', hoursAgo: 150, pullRequest: 128, candidateRevision: hex('pr128-1', 40), changes: [TAX, TAX_FLOW, TAX_READ, STATUS_404, PRICE_TYPE, CACHE_HEADER] },
  { key: 'pr128-2', hoursAgo: 126, pullRequest: 128, candidateRevision: hex('pr128-2', 40), changes: [TAX, TAX_FLOW, TAX_READ, CACHE_HEADER] },
  { key: 'pr128-3', hoursAgo: 98, pullRequest: 128, candidateRevision: hex('pr128-3', 40), changes: [] },
  {
    key: 'pr131-1', hoursAgo: 71, pullRequest: 131, candidateRevision: hex('pr131-1', 40), changes: [NEXT_MISSING],
    troubles: [
      { scenario: 'workflow:refund', outcome: 'error', reason_code: 'candidate_unreachable', reason: 'candidate: connection refused (ECONNREFUSED) after 3 attempts' },
      { scenario: 'openapi:GET /shipping/rates:default', outcome: 'error', reason_code: 'timeout', reason: 'candidate: no response within 10s' },
    ],
  },
  {
    key: 'pr134-1', hoursAgo: 27, pullRequest: 134, candidateRevision: hex('pr134-1', 40), changes: [CURRENCY_ADDED, NEXT_MISSING, STOCK_FLAKY, CACHE_HEADER],
    troubles: [{ scenario: 'openapi:POST /carts:missing_required:currency', outcome: 'inconclusive', reason_code: 'rate_limited', reason: 'both environments answered 429; no behaviour to compare' }],
  },
  // Same revisions and configuration as the run before: its reviews apply here too.
  { key: 'pr134-2', hoursAgo: 3, pullRequest: 134, candidateRevision: hex('pr134-1', 40), changes: [CURRENCY_ADDED, NEXT_MISSING, STOCK_FLAKY, CACHE_HEADER] },
];

function setPath(body: Json | undefined, change: Change): Json | undefined {
  // Only top-level `$.field` paths are materialised in the demo bodies; deeper ones are shown via the difference.
  const match = /^\$\.([a-z_]+)$/.exec(change.path);
  if (!match || body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  const copy: { [key: string]: Json } = { ...body };
  if (change.candidate === undefined) delete copy[match[1]!];
  else copy[match[1]!] = change.candidate;
  return copy;
}

function exchange(base: string, spec: StepSpec, side: 'baseline' | 'candidate', changes: Change[], ms: number): Exchange {
  let status = spec.status ?? 200;
  let body = spec.body;
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'max-age=60' };
  if (side === 'candidate') {
    for (const change of changes) {
      if (change.location === 'status') status = change.candidate as number;
      else if (change.location === 'header') headers[change.path] = String(change.candidate);
      else body = setPath(body, change);
    }
  }
  if (body === undefined) delete headers['content-type'];
  return {
    request: {
      method: spec.method,
      url: `${base}${spec.path}`,
      headers: { accept: 'application/json', authorization: '[REDACTED]', ...(spec.requestBody !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(spec.requestBody !== undefined ? { body: spec.requestBody } : {}),
    },
    response: {
      status,
      headers,
      ...(body !== undefined ? { body } : {}),
      body_bytes: body === undefined ? 0 : JSON.stringify(body).length,
      duration_ms: ms,
    },
  };
}

function buildScenario(spec: ScenarioSpec, run: RunSpec, candidateUrl: string, seed: number): ScenarioResult {
  const trouble = run.troubles?.find((t) => t.scenario === spec.id);
  const mutating = spec.steps.some((s) => s.method !== 'GET');
  const source = { kind: spec.kind, file: spec.file, ...(spec.operation ? { operation: spec.operation } : {}), ...(spec.variation ? { variation: spec.variation } : {}) };
  if (trouble) {
    const first = spec.steps[0]!;
    const failed: StepResult = {
      id: first.id,
      name: `${first.method} ${first.path}`,
      phase: first.phase ?? 'step',
      compared: true,
      outcome: trouble.outcome,
      reason: trouble.reason,
      baseline: exchange(BASELINE_URL, first, 'baseline', [], 40),
      candidate:
        trouble.outcome === 'error'
          ? { request: exchange(candidateUrl, first, 'candidate', [], 0).request, error: { kind: trouble.reason_code === 'timeout' ? 'timeout' : 'connect', message: trouble.reason } }
          : exchange(candidateUrl, { ...first, status: 429, body: { error: { code: 'rate_limited' } } }, 'candidate', [], 12),
      differences: [],
    };
    const rest = spec.steps.slice(1).map<StepResult>((s) => ({ id: s.id, name: `${s.method} ${s.path}`, phase: s.phase ?? 'step', compared: false, outcome: 'skipped', reason: 'an earlier step did not complete', differences: [] }));
    return { id: spec.id, name: spec.name, source, tags: spec.tags, outcome: trouble.outcome, reason: trouble.reason, reason_code: trouble.reason_code, duration_ms: trouble.reason_code === 'timeout' ? 10_040 : 310, mutating, steps: [failed, ...rest] };
  }

  const steps = spec.steps.map<StepResult>((s, index) => {
    const changes = run.changes.filter((c) => c.scenario === spec.id && c.step === s.id);
    const compared = (s.phase ?? 'step') === 'step';
    const differences = changes.map<Difference>((c) => ({
      id: hex([spec.id, s.id, c.location, c.path, c.kind, JSON.stringify(c.baseline), JSON.stringify(c.candidate)].join('|'), 32),
      kind: c.kind,
      location: c.location,
      path: c.path,
      ...(c.baseline !== undefined ? { baseline: c.baseline } : {}),
      ...(c.candidate !== undefined ? { candidate: c.candidate } : {}),
      message: c.message,
      ...(typeof c.baseline === 'number' && typeof c.candidate === 'number' ? { delta: c.candidate - c.baseline } : {}),
      ...(c.nondeterministic ? { nondeterministic: true } : {}),
    }));
    const ms = 18 + ((seed + index * 7 + spec.id.length) % 60);
    return {
      id: s.id,
      name: `${s.method} ${s.path}`,
      phase: s.phase ?? 'step',
      compared,
      outcome: differences.length > 0 ? 'changed' : 'unchanged',
      baseline: exchange(BASELINE_URL, s, 'baseline', [], ms),
      candidate: exchange(candidateUrl, s, 'candidate', changes, ms + 4),
      differences,
      ...(s.extracted ? { extracted: { baseline: s.extracted, candidate: s.extracted } } : {}),
    };
  });
  const changed = steps.some((s) => s.outcome === 'changed');
  return {
    id: spec.id,
    name: spec.name,
    source,
    tags: spec.tags,
    outcome: changed ? 'changed' : 'unchanged',
    duration_ms: steps.reduce((n, s) => n + (s.baseline?.response?.duration_ms ?? 0) + (s.candidate?.response?.duration_ms ?? 0), 0),
    mutating,
    ...(mutating && spec.kind === 'workflow' ? { state_verified: true } : {}),
    steps,
  };
}

/** Six plausible runs, oldest first. `now` anchors the timestamps. */
export function demoReports(now = Date.now()): Report[] {
  return RUNS.map((run, index) => {
    const seed = 1000 + index * 37;
    const candidateUrl = `https://shop-api-pr-${run.pullRequest}.preview.example.com`;
    const scenarios = CATALOGUE.map((spec) => buildScenario(spec, run, candidateUrl, seed));
    const count = (outcome: Outcome) => scenarios.filter((s) => s.outcome === outcome).length;
    const differences = scenarios.reduce((n, s) => n + s.steps.reduce((m, st) => m + st.differences.length, 0), 0);
    const [changed, errors, inconclusive] = [count('changed'), count('error'), count('inconclusive')];
    const violations = [
      ...(changed ? [`${changed} scenario${changed === 1 ? '' : 's'} changed behaviour`] : []),
      ...(errors ? [`${errors} scenario${errors === 1 ? '' : 's'} could not run (environment errors)`] : []),
    ];
    const started = now - run.hoursAgo * 3_600_000;
    const duration = 9_000 + seed * 3;
    return {
      schema: 'parity.report/v1',
      run: {
        id: `run_${hex(`demo:${run.key}`, 24)}`,
        started_at: new Date(started).toISOString(),
        finished_at: new Date(started + duration).toISOString(),
        duration_ms: duration,
        seed,
        nonce: hex(`nonce:${run.key}`, 12),
        tool: { name: 'parity', version: '0.1.0' },
        config_fingerprint: `sha256:${hex('demo-comparison-config-v1', 40)}`,
        cancelled: false,
        dry_run: false,
        baseline: { name: 'baseline', url: BASELINE_URL, revision: MAIN },
        candidate: { name: 'candidate', url: candidateUrl, revision: run.candidateRevision },
        git: {
          repository: 'x1991labs/parity',
          ref: `refs/pull/${run.pullRequest}/merge`,
          pull_request: run.pullRequest,
          workflow_run_url: `https://github.com/x1991labs/parity/actions/runs/${9_100_000_000 + index * 4211}`,
        },
      },
      summary: { total: scenarios.length, unchanged: count('unchanged'), changed, errors, inconclusive, skipped: count('skipped'), differences, requests: scenarios.reduce((n, s) => n + s.steps.length * 2, 0) },
      policy: {
        unexpected_changes: 'fail',
        environment_errors: 'fail',
        inconclusive: 'warn',
        verdict: changed || errors ? 'fail' : 'pass',
        exit_code: (changed ? 1 : 0) | (errors ? 2 : 0),
        violations,
      },
      comparison: { status: 'exact', body: 'semantic', headers: ['content-type', 'cache-control'], ignore: ['$.request_id', '$..updated_at'], arrays: 'ordered', null_vs_missing: 'distinct', numeric_tolerance: 0 },
      scenarios,
    } satisfies Report;
  });
}
