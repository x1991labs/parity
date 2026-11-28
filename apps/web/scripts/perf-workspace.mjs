/**
 * npm run perf:workspace -w @x1991/parity-web [-- --scenarios 10000] [--base http://localhost:8799] [--json out.json] [--keep]
 *
 * Measures the AUTHENTICATED workspace on a production build, with a realistic
 * large run: a report of 10,000 scenarios (the most the service accepts)
 * uploaded through the real ingestion endpoint and read back through the real API.
 *
 * It needs the local Workers preview, which is the production build running in
 * workerd with development sign-in (see apps/web/PERFORMANCE.md):
 *
 *     npm run cf:db -w @x1991/parity-web
 *     npm run cf:preview -w @x1991/parity-web
 *
 * What it reports, and fails on when a budget is missed:
 *   - Lighthouse (desktop profile, the workspace is a desktop tool) for the
 *     projects page, the project page and the 10,000-scenario run page
 *   - Lighthouse (default mobile profile, 4× CPU slowdown) for the run page, as a stress figure
 *   - interaction latency on the run page with the CPU slowed 4×: filtering,
 *     keyboard navigation, scrolling the scenario list, opening a scenario
 *   - how many DOM nodes the run page holds (virtualisation keeps it flat)
 *
 * Everything it creates (one project) is deleted at the end unless --keep is given.
 */
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { brotliCompressSync, gzipSync, constants as zlib } from 'node:zlib';
import lighthouse, { desktopConfig } from 'lighthouse';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const BASE = option('--base', 'http://localhost:8799');
const SCENARIOS = Number(option('--scenarios', '10000'));
const JSON_OUT = option('--json', null);
const KEEP = args.includes('--keep');
/** Colour scheme the pages are audited in: light (default) or dark. Audit both before changing a colour. */
const SCHEME = option('--scheme', 'light');
// Interaction budgets assume a developer-class machine slowed 4×. A shared CI
// runner is already several times slower, so CI passes --cpu-slowdown 1.
const CPU_SLOWDOWN = Number(option('--cpu-slowdown', '4'));
// Cloudflare's edge compresses text responses (Brotli); local workerd does not.
// By default the browser goes through a small proxy that does the same, so the
// measurement matches what production serves. --no-edge-compression measures raw.
const EDGE_COMPRESSION = !args.includes('--no-edge-compression');
// One sample on a shared CI runner is noise: the same commit has scored 87 and 98. Each page
// and each interaction is measured SAMPLES times and judged on the median, which a busy
// neighbour cannot move and a real regression does. The budgets themselves do not change.
const SAMPLES = Math.max(1, Number(option('--samples', '1')));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
};
const CHROME = process.env.CHROME_PATH;

/** Budgets. A missed budget fails the script. */
const BUDGET = {
  desktopPerformance: 95, // Lighthouse performance score, every workspace page
  accessibility: 100,
  bestPractices: 100,
  interactionMs: 200, // worst interaction-to-next-paint with 4× CPU slowdown ("good" INP is ≤ 200 ms)
  scrollFrameP95Ms: 50, // 95th-percentile frame while flinging the 10,000-row list, 4× CPU slowdown
  domNodes: 2500, // the run page must not grow with the number of scenarios
};

if (!CHROME) {
  console.error('Set CHROME_PATH to a Chrome or Chromium binary.');
  process.exit(1);
}

// ---- API ------------------------------------------------------------------------

let cookie = '';
async function api(method, pathname, { body, token, raw } = {}) {
  const init = { method, headers: {} };
  if (token) init.headers.authorization = `Bearer ${token}`;
  else if (cookie) init.headers.cookie = cookie;
  if (!token && method !== 'GET') init.headers.origin = BASE;
  if (raw !== undefined) {
    init.body = raw;
    init.headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const started = performance.now();
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, text, json, ms: Math.round(performance.now() - started), bytes: text.length };
}
function expect(res, status, what) {
  if (res.status !== status) throw new Error(`${what}: HTTP ${res.status} ${res.text.slice(0, 300)}`);
  return res;
}

/**
 * A `parity.report/v1` report with exactly `count` scenarios, shaped like the
 * engine's output for an API with small JSON responses: one compared step per
 * scenario, one in six scenarios changed with two differences. Deterministic.
 */
function largeReport(count) {
  let seed = 0x9e3779b9;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const word = () => next().toString(36);
  const operations = ['GET /products', 'GET /products/{id}', 'POST /orders', 'GET /orders/{id}', 'GET /customers/{id}', 'PATCH /orders/{id}', 'GET /inventory', 'DELETE /carts/{id}'];
  const exchange = (variant, path, body) => ({
    request: { method: path.split(' ')[0], url: `https://${variant}.example.test${path.split(' ')[1]}?v=${next() % 50}`, headers: { accept: 'application/json' } },
    response: { status: 200, headers: { 'content-type': 'application/json' }, body, body_bytes: 120, duration_ms: next() % 40 },
  });
  const scenarios = [];
  for (let i = 0; i < count; i++) {
    const operation = operations[i % operations.length];
    const changed = i % 6 === 0;
    const errored = i % 997 === 5;
    const baselineBody = { id: `obj_${word()}`, name: `Item ${word()}`, price: (next() % 100000) / 100, stock: next() % 500, tags: ['a', 'b'] };
    const candidateBody = changed ? { ...baselineBody, price: baselineBody.price + 1 } : baselineBody;
    const outcome = errored ? 'error' : changed ? 'changed' : 'unchanged';
    scenarios.push({
      id: `openapi:${operation}#variation-${i}`,
      name: `${operation} · variation ${i}`,
      source: { kind: 'openapi', file: 'openapi.yaml', operation, variation: `variation-${i}` },
      tags: [operation.split('/')[1].replace(/[{}]/g, ''), changed ? 'changed' : 'valid'],
      outcome,
      ...(errored ? { reason: 'The candidate did not respond.', reason_code: 'candidate_unreachable' } : {}),
      duration_ms: next() % 80,
      mutating: !operation.startsWith('GET'),
      steps: [
        {
          id: 'request',
          name: operation,
          phase: 'step',
          compared: true,
          outcome,
          baseline: exchange('baseline', operation, baselineBody),
          candidate: exchange('candidate', operation, candidateBody),
          differences:
            changed && !errored
              ? [
                  { id: `d_${i}_a`, kind: 'value_changed', location: 'body', path: '$.price', baseline: baselineBody.price, candidate: candidateBody.price, message: '`$.price` changed.', nondeterministic: false },
                  { id: `d_${i}_b`, kind: 'value_changed', location: 'header', path: 'etag', baseline: 'a', candidate: 'b', message: 'Header `etag` changed.', nondeterministic: false },
                ]
              : [],
        },
      ],
    });
  }
  const tally = (outcome) => scenarios.filter((s) => s.outcome === outcome).length;
  const changedCount = tally('changed');
  return {
    schema: 'parity.report/v1',
    run: {
      id: `perf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      started_at: '2026-11-28T10:00:00.000Z',
      finished_at: '2026-11-28T10:04:00.000Z',
      duration_ms: 240000,
      seed: 42,
      nonce: 'perf',
      tool: { name: 'parity', version: '0.1.0' },
      config_fingerprint: 'cfg-perf',
      cancelled: false,
      dry_run: false,
      baseline: { name: 'baseline', url: 'https://baseline.example.test', revision: 'base-1' },
      candidate: { name: 'candidate', url: 'https://candidate.example.test', revision: 'cand-1' },
      git: { repository: 'x1991labs/parity', ref: 'refs/heads/perf', pull_request: 1 },
    },
    summary: { total: count, unchanged: tally('unchanged'), changed: changedCount, errors: tally('error'), inconclusive: 0, skipped: 0, differences: changedCount * 2, requests: count * 2 },
    policy: { unexpected_changes: 'warn', environment_errors: 'warn', inconclusive: 'warn', verdict: 'pass', exit_code: 0, violations: [] },
    comparison: { status: 'exact', body: 'semantic', headers: ['content-type'], ignore: [], arrays: 'ordered', null_vs_missing: 'distinct', numeric_tolerance: 0 },
    scenarios,
  };
}

// ---- Edge compression -----------------------------------------------------------

/**
 * A pass-through proxy that compresses compressible responses, as the Cloudflare
 * edge does: Brotli when the browser accepts it, otherwise gzip. (Browsers only
 * offer Brotli over HTTPS, so over http://localhost this measures gzip, the
 * larger of the two.)
 */
function startEdgeProxy(target) {
  const upstream = new URL(target);
  const server = http.createServer((req, res) => {
    const proxied = http.request(
      { host: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers: { ...req.headers, host: upstream.host, 'accept-encoding': 'identity' } },
      (origin) => {
        const type = String(origin.headers['content-type'] ?? '');
        const compressible = /^(text\/|application\/(json|javascript|xml)|image\/svg)/.test(type) && (!origin.headers['content-encoding'] || origin.headers['content-encoding'] === 'identity');
        const accepts = String(req.headers['accept-encoding'] ?? '');
        const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
        if (!compressible || !encoding) {
          res.writeHead(origin.statusCode ?? 502, origin.headers);
          origin.pipe(res);
          return;
        }
        const chunks = [];
        origin.on('data', (chunk) => chunks.push(chunk));
        origin.on('end', () => {
          // Quality 4 is in the range the edge uses for dynamic responses.
          const raw = Buffer.concat(chunks);
          const body = encoding === 'br' ? brotliCompressSync(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } }) : gzipSync(raw, { level: 6 });
          const headers = { ...origin.headers, 'content-encoding': encoding, 'content-length': String(body.length), vary: 'Accept-Encoding' };
          delete headers['transfer-encoding'];
          res.writeHead(origin.statusCode ?? 502, headers);
          res.end(body);
        });
      },
    );
    proxied.on('error', () => res.writeHead(502).end());
    req.pipe(proxied);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://localhost:${server.address().port}`, close: () => server.close() })));
}

// ---- Lighthouse -----------------------------------------------------------------

async function audit(browser, url, profile) {
  const port = Number(new URL(browser.wsEndpoint()).port);
  // disableStorageReset keeps the session cookie; the page is audited signed in.
  const flags = { port, output: 'json', logLevel: 'error', disableStorageReset: true, onlyCategories: ['performance', 'accessibility', 'best-practices'] };
  const result = await lighthouse(url, flags, profile === 'desktop' ? desktopConfig : undefined);
  const { categories, audits } = result.lhr;
  if (result.lhr.runtimeError) throw new Error(`Lighthouse: ${result.lhr.runtimeError.message}`);
  const failing = (category) =>
    categories[category].auditRefs.filter((ref) => audits[ref.id].score !== null && audits[ref.id].score < 1).map((ref) => ref.id);
  return {
    url: new URL(url).pathname,
    profile,
    performance: Math.round(categories.performance.score * 100),
    accessibility: Math.round(categories.accessibility.score * 100),
    bestPractices: Math.round(categories['best-practices'].score * 100),
    fcpMs: Math.round(audits['first-contentful-paint'].numericValue),
    lcpMs: Math.round(audits['largest-contentful-paint'].numericValue),
    // As it happened on this machine, before Lighthouse's network and CPU simulation.
    observedLcpMs: Math.round(audits.metrics?.details?.items?.[0]?.observedLargestContentfulPaint ?? 0),
    tbtMs: Math.round(audits['total-blocking-time'].numericValue),
    cls: Number(audits['cumulative-layout-shift'].numericValue.toFixed(3)),
    failing: [...failing('accessibility'), ...failing('best-practices')],
    // Which elements, for the JSON output: enough to find and fix them.
    failingElements: [...failing('accessibility'), ...failing('best-practices')].flatMap((id) =>
      (audits[id].details?.items ?? []).slice(0, 8).map((item) => ({ audit: id, selector: item.node?.selector, snippet: item.node?.snippet?.slice(0, 160), why: item.node?.explanation?.replace(/\s+/g, ' ').slice(0, 200) })),
    ),
    requests: (audits['network-requests']?.details?.items ?? []).filter((r) => r.url.includes('/api/')).map((r) => ({ url: new URL(r.url).pathname.split('/').slice(-2).join('/') + new URL(r.url).search, start: Math.round(r.networkRequestTime - (audits['network-requests'].details.items[0].networkRequestTime)), end: Math.round(r.networkEndTime - (audits['network-requests'].details.items[0].networkRequestTime)), kb: Math.round(r.transferSize / 1024) })),
    lcpElement: audits['lcp-breakdown-insight']?.details?.items?.find((item) => item.type === 'node')?.selector,
  };
}

// ---- Interactions ---------------------------------------------------------------

/** Runs `action`, returns the slowest interaction (input → next paint) it caused, in ms. */
async function interaction(page, action) {
  await page.evaluate(() => {
    window.__events = [];
    window.__observer?.disconnect();
    window.__observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__events.push(entry.duration);
    });
    window.__observer.observe({ type: 'event', durationThreshold: 16, buffered: false });
  });
  await action();
  await new Promise((resolve) => setTimeout(resolve, 600));
  const durations = await page.evaluate(() => window.__events);
  return durations.length ? Math.max(...durations) : 0; // below the 16 ms reporting threshold
}

async function measureRunPage(browser, url) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const session = await page.createCDPSession();
  await session.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN });

  const started = performance.now();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[role="listbox"][aria-label="Scenarios"] [role="option"]');
  const listReadyMs = Math.round(performance.now() - started);

  const counts = () =>
    page.evaluate(() => ({
      domNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[role="listbox"][aria-label="Scenarios"] [role="option"]').length,
    }));
  // Show every scenario, whatever the default outcome filter is.
  await page.evaluate(() => {
    const all = [...document.querySelectorAll('[role="tablist"][aria-label="Outcome"] [role="tab"]')].find((tab) => tab.textContent.trim().startsWith('All'));
    all?.click();
  });
  // The list arrives in pages. Wait for the count to reach the whole run instead of reading it
  // after a fixed pause: a pause that was long enough on one sample was too short on the next.
  const readListed = () =>
    page.evaluate(() => {
      const all = [...document.querySelectorAll('[role="tablist"][aria-label="Outcome"] [role="tab"]')].find((tab) => tab.textContent.trim().startsWith('All'));
      return Number((all?.textContent.match(/[\d,]+/) ?? ['0'])[0].replace(/,/g, ''));
    });
  let listed = 0;
  for (let waited = 0; waited < 15000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    listed = await readListed();
    if (listed >= SCENARIOS) break;
  }
  const initial = await counts();

  // Keyboard navigation: move down the list 30 times.
  await page.focus('body');
  const keyboardMs = await interaction(page, async () => {
    for (let i = 0; i < 30; i++) await page.keyboard.press('j', { delay: 10 });
  });

  // Filtering: type a query that narrows 10,000 rows, one keystroke at a time.
  const filterMs = await interaction(page, async () => {
    await page.click('input[aria-label="Filter scenarios"]');
    await page.keyboard.type('variation 77', { delay: 40 });
  });
  const filtered = await counts();
  const clearMs = await interaction(page, async () => {
    for (let i = 0; i < 12; i++) await page.keyboard.press('Backspace', { delay: 30 });
  });

  // Opening a scenario: click a row and wait for its detail.
  const openMs = await interaction(page, async () => {
    const rows = await page.$$('[role="listbox"][aria-label="Scenarios"] [role="option"]');
    await rows[Math.min(6, rows.length - 1)].click();
  });

  // Scrolling: fling through the whole list and record every frame.
  const frames = await page.evaluate(async () => {
    const list = document.querySelector('[role="listbox"][aria-label="Scenarios"]');
    const deltas = [];
    let last = performance.now();
    const total = list.scrollHeight - list.clientHeight;
    const steps = 240; // four seconds at 60 Hz
    for (let i = 1; i <= steps; i++) {
      list.scrollTop = (total * i) / steps;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      deltas.push(now - last);
      last = now;
    }
    deltas.sort((a, b) => a - b);
    return { p50: deltas[Math.floor(deltas.length * 0.5)], p95: deltas[Math.floor(deltas.length * 0.95)], max: deltas[deltas.length - 1], scrolledPx: total };
  });
  const afterScroll = await counts();
  await page.close();

  return {
    cpuSlowdown: CPU_SLOWDOWN,
    listReadyMs,
    domNodes: Math.max(initial.domNodes, afterScroll.domNodes),
    listedScenarios: listed,
    renderedRows: initial.renderedRows,
    rowsAfterFilter: filtered.renderedRows,
    keyboardMs: Math.round(keyboardMs),
    filterMs: Math.round(Math.max(filterMs, clearMs)),
    openScenarioMs: Math.round(openMs),
    scrollFrameP50Ms: Number(frames.p50.toFixed(1)),
    scrollFrameP95Ms: Number(frames.p95.toFixed(1)),
    scrollFrameMaxMs: Number(frames.max.toFixed(1)),
    scrolledPx: Math.round(frames.scrolledPx),
  };
}

// ---- Main -----------------------------------------------------------------------

const results = { base: BASE, scenarios: SCENARIOS, budgets: BUDGET };
let org;
let project;
let browser;
let edge;
const failures = [];

try {
  let res = expect(await api('POST', '/api/dev/session', { body: { user: 'admin' } }), 200, 'development sign-in (is the preview running?)');
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  org = res.json.org.id;
  expect(await api('POST', `/api/orgs/${org}/billing/dev-plan`, { body: { plan: 'team', seats: 3 } }), 200, 'switch to the Team plan');

  const slug = `perf-${Date.now().toString(36)}`;
  res = expect(await api('POST', `/api/orgs/${org}/projects`, { body: { name: `Perf ${slug}`, slug } }), 201, 'create a project');
  project = res.json.project.id;
  res = expect(await api('POST', `/api/orgs/${org}/projects/${project}/tokens`, { body: { name: 'perf' } }), 201, 'create a token');
  const token = res.json.secret;

  const payload = JSON.stringify(largeReport(SCENARIOS));
  res = expect(await api('POST', '/api/v1/ingest', { token, raw: payload }), 201, 'ingest');
  const run = res.json.run.id;
  results.ingest = { reportMB: Number((payload.length / 1048576).toFixed(2)), ms: res.ms };
  console.log(`ingested ${SCENARIOS.toLocaleString('en-US')} scenarios (${results.ingest.reportMB} MB) in ${res.ms} ms`);

  res = expect(await api('GET', `/api/orgs/${org}/runs/${run}`), 200, 'read the run');
  if (res.json.scenarios.length !== SCENARIOS) throw new Error(`the API returned ${res.json.scenarios.length} scenarios, expected ${SCENARIOS}`);
  results.runApi = { ms: res.ms, responseMB: Number((res.bytes / 1048576).toFixed(2)) };
  console.log(`run API: ${results.runApi.responseMB} MB in ${res.ms} ms`);

  edge = EDGE_COMPRESSION ? await startEdgeProxy(BASE) : null;
  const ORIGIN = edge?.url ?? BASE;
  results.edgeCompression = EDGE_COMPRESSION;
  // A headless Chrome follows the machine's colour scheme; pin it so a laptop and CI audit the same theme.
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', `--blink-settings=preferredColorScheme=${SCHEME === 'dark' ? 0 : 1}`] });
  const [name, value] = cookie.split(/=(.*)/s);
  await browser.setCookie({ name, value, domain: new URL(BASE).hostname, path: '/', httpOnly: true });

  const runUrl = `${ORIGIN}/app/projects/${slug}/runs/${run}`;
  results.lighthouse = [];
  for (const [url, profile] of [
    [`${ORIGIN}/app`, 'desktop'],
    [`${ORIGIN}/app/projects/${slug}`, 'desktop'],
    [runUrl, 'desktop'],
    [runUrl, 'mobile'],
  ]) {
    // The first load of a page compiles it in the server; that is not what the budget is about.
    await fetch(url, { headers: { cookie } }).catch(() => {});
    const samples = [];
    for (let i = 0; i < SAMPLES; i++) samples.push(await audit(browser, url, profile));
    // Speed is judged on the median sample. Accessibility and best practices do not depend on
    // load, so the worst sample counts: a failure in any run is a failure.
    const typical = [...samples].sort((a, b) => a.performance - b.performance)[Math.floor((samples.length - 1) / 2)];
    const worst = (key) => samples.reduce((least, sample) => (sample[key] < least[key] ? sample : least));
    const row = {
      ...typical,
      accessibility: worst('accessibility').accessibility,
      bestPractices: worst('bestPractices').bestPractices,
      failing: [...new Set(samples.flatMap((sample) => sample.failing))],
      performanceSamples: samples.map((sample) => sample.performance),
    };
    results.lighthouse.push(row);
    console.log(
      `lighthouse ${profile.padEnd(7)} ${row.url.replace(run, '<run>').padEnd(44)} perf ${row.performance}${SAMPLES > 1 ? ` (median of ${row.performanceSamples.join(', ')})` : ''}  a11y ${row.accessibility}  bp ${row.bestPractices}  LCP ${row.lcpMs} ms  TBT ${row.tbtMs} ms  CLS ${row.cls}${row.failing.length ? `  failing: ${row.failing.join(', ')}` : ''}`,
    );
    if (profile === 'desktop' && row.performance < BUDGET.desktopPerformance) failures.push(`${row.url}: performance ${row.performance} < ${BUDGET.desktopPerformance}`);
    if (row.accessibility < BUDGET.accessibility) failures.push(`${row.url} (${profile}): accessibility ${row.accessibility}: ${row.failing.join(', ')}`);
    if (row.bestPractices < BUDGET.bestPractices) failures.push(`${row.url} (${profile}): best practices ${row.bestPractices}: ${row.failing.join(', ')}`);
  }

  const runs = [];
  for (let i = 0; i < SAMPLES; i++) runs.push(await measureRunPage(browser, runUrl));
  const ui = { ...runs[0] };
  for (const key of ['listReadyMs', 'keyboardMs', 'filterMs', 'openScenarioMs', 'scrollFrameP50Ms', 'scrollFrameP95Ms']) ui[key] = median(runs.map((run) => run[key]));
  // Structure is not noisy: the largest DOM and the smallest list seen are what count.
  ui.domNodes = Math.max(...runs.map((run) => run.domNodes));
  ui.listedScenarios = Math.min(...runs.map((run) => run.listedScenarios));
  ui.scrollFrameMaxMs = Math.max(...runs.map((run) => run.scrollFrameMaxMs));
  ui.samples = runs.map((run) => ({ keyboardMs: run.keyboardMs, filterMs: run.filterMs, openScenarioMs: run.openScenarioMs, scrollFrameP95Ms: run.scrollFrameP95Ms }));
  results.interaction = ui;
  console.log(`run page, CPU slowed ${ui.cpuSlowdown}×: list ready in ${ui.listReadyMs} ms, ${ui.domNodes} DOM nodes, ${ui.renderedRows} of ${ui.listedScenarios.toLocaleString('en-US')} listed rows in the DOM`);
  console.log(`  keyboard ${ui.keyboardMs} ms · filter ${ui.filterMs} ms · open scenario ${ui.openScenarioMs} ms (worst input-to-paint)`);
  if (SAMPLES > 1) console.log(`  medians of ${SAMPLES} runs; filter samples ${runs.map((run) => run.filterMs).join(', ')} ms, scroll p95 samples ${runs.map((run) => run.scrollFrameP95Ms).join(', ')} ms`);
  console.log(`  scroll ${ui.scrolledPx} px: frame p50 ${ui.scrollFrameP50Ms} ms, p95 ${ui.scrollFrameP95Ms} ms, max ${ui.scrollFrameMaxMs} ms`);
  for (const [label, value] of [['keyboard navigation', ui.keyboardMs], ['filtering', ui.filterMs], ['opening a scenario', ui.openScenarioMs]]) {
    if (value > BUDGET.interactionMs) failures.push(`${label}: ${value} ms > ${BUDGET.interactionMs} ms`);
  }
  if (ui.scrollFrameP95Ms > BUDGET.scrollFrameP95Ms) failures.push(`scrolling: p95 frame ${ui.scrollFrameP95Ms} ms > ${BUDGET.scrollFrameP95Ms} ms`);
  if (ui.listedScenarios !== SCENARIOS) failures.push(`the list shows ${ui.listedScenarios} scenarios, expected ${SCENARIOS}`);
  if (ui.domNodes > BUDGET.domNodes) failures.push(`DOM size: ${ui.domNodes} nodes > ${BUDGET.domNodes}`);
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  await browser?.close().catch(() => {});
  edge?.close();
  if (project && !KEEP) await api('DELETE', `/api/orgs/${org}/projects/${project}`).catch(() => {});
}

results.failures = failures;
if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify(results, null, 2)}\n`);
if (failures.length) {
  console.error(`\nBudgets missed:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  process.exit(1);
}
console.log('\nAll workspace budgets met.');
