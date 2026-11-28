/**
 * Synthetic `parity.report/v1` documents for measurements. Shaped like the
 * engine's real output (see fixtures/reports): OpenAPI scenarios with one
 * compared step, JSON response bodies, a share of changed scenarios with
 * differences. Deterministic for a given size.
 */

/** A report whose JSON is approximately `targetBytes` long. */
export function syntheticReport(targetBytes, runId = `bench_${targetBytes}_${Date.now().toString(36)}`) {
  let seed = 0x9e3779b9 ^ targetBytes;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const word = () => next().toString(36);
  const items = (count) =>
    Array.from({ length: count }, (_, i) => ({
      sku: `SKU-${i}-${word()}`,
      name: `Product ${word()} ${word()}`,
      category: ['books', 'games', 'tools'][next() % 3],
      price: (next() % 100000) / 100,
      stock: next() % 500,
      discontinued_at: next() % 7 === 0 ? '2026-11-01T00:00:00.000Z' : null,
    }));
  const exchange = (variant, body) => ({
    request: { method: 'GET', url: `https://${variant}.example.test/products?page=${next() % 50}`, headers: { accept: 'application/json', authorization: '[REDACTED]' } },
    response: {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': `${word()}-${word()}`, date: 'Sat, 28 Nov 2026 15:51:55 GMT' },
      body,
      body_bytes: 2000,
      duration_ms: next() % 40,
    },
  });

  const scenarios = [];
  let bytes = 1200; // the report head
  for (let i = 0; bytes < targetBytes; i++) {
    const changed = i % 6 === 0;
    const baselineBody = { items: items(12), total: 12, requestId: word() };
    const candidateBody = changed ? { ...baselineBody, items: baselineBody.items.map((item, n) => (n === 3 ? { ...item, price: item.price + 1 } : item)) } : baselineBody;
    const differences = changed
      ? [
          { id: `d_${i}_a`, kind: 'value_changed', location: 'body', path: '$.items[3].price', baseline: baselineBody.items[3].price, candidate: candidateBody.items[3].price, message: 'value changed' },
          { id: `d_${i}_b`, kind: 'value_changed', location: 'header', path: 'x-request-id', baseline: 'a', candidate: 'b', message: 'header changed', nondeterministic: true },
        ]
      : [];
    const scenario = {
      id: `openapi:GET /products#variation-${i}`,
      name: `GET /products · variation ${i}`,
      source: { kind: 'openapi', file: 'openapi.yaml', operation: 'GET /products', variation: `variation-${i}` },
      tags: ['catalog', changed ? 'changed' : 'valid'],
      outcome: changed ? 'changed' : 'unchanged',
      duration_ms: next() % 80,
      mutating: false,
      steps: [
        {
          id: 'request',
          name: 'GET /products',
          phase: 'step',
          compared: true,
          outcome: changed ? 'changed' : 'unchanged',
          baseline: exchange('baseline', baselineBody),
          candidate: exchange('candidate', candidateBody),
          differences,
        },
      ],
    };
    bytes += JSON.stringify(scenario).length + 1;
    scenarios.push(scenario);
  }
  const changedCount = scenarios.filter((s) => s.outcome === 'changed').length;
  return {
    schema: 'parity.report/v1',
    run: {
      id: runId,
      started_at: '2026-11-28T10:00:00.000Z',
      finished_at: '2026-11-28T10:01:00.000Z',
      duration_ms: 60000,
      seed: 42,
      nonce: 'bench',
      tool: { name: 'parity', version: '0.1.0' },
      config_fingerprint: 'cfg-bench',
      cancelled: false,
      dry_run: false,
      baseline: { name: 'baseline', url: 'https://baseline.example.test', revision: 'base-1' },
      candidate: { name: 'candidate', url: 'https://candidate.example.test', revision: 'cand-1' },
      git: { repository: 'x1991labs/parity', ref: 'refs/heads/bench', pull_request: 1 },
    },
    summary: { total: scenarios.length, unchanged: scenarios.length - changedCount, changed: changedCount, errors: 0, inconclusive: 0, skipped: 0, differences: changedCount * 2, requests: scenarios.length * 2 },
    // A passing verdict: the benchmark measures ingestion, not notification email.
    policy: { unexpected_changes: 'warn', environment_errors: 'fail', inconclusive: 'warn', verdict: 'pass', exit_code: 0, violations: [] },
    comparison: { status: 'exact', body: 'semantic', headers: ['content-type'], ignore: [], arrays: 'ordered', null_vs_missing: 'distinct', numeric_tolerance: 0 },
    scenarios,
  };
}

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
export const MB = 1024 * 1024;
