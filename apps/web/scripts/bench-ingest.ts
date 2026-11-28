/**
 * node --expose-gc --experimental-strip-types scripts/bench-ingest.ts [megabytes …]
 * (npm run bench:ingest -w @x1991/parity-web)
 *
 * CPU time and peak memory of the CPU-only part of report ingestion — read,
 * parse, hash, validate, sanitise, serialise, compress, encrypt — for synthetic
 * reports, in Node. No database, no blob store, no network.
 *
 *   current   the production code path (readBodyText, readReportHead, prepareScenarios)
 *   previous  the pipeline before the Workers work, kept here as the baseline:
 *             whole-body Buffer, canonical JSON of the whole report as one
 *             string, one zod parse of the whole report, three serialisations
 *             per scenario, Buffer.concat for every blob
 *
 * Node is a proxy for workerd (same V8, native zlib and WebCrypto in both);
 * `npm run cf:bench` measures wall time in real local workerd.
 */
import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { MB, median, syntheticReport } from './bench-lib.mjs';

process.env.PARITY_SKIP_ENV_FILES = '1';
process.env.PARITY_DATA_KEY ??= Buffer.alloc(32, 7).toString('base64');
process.env.PARITY_INGEST_MAX_BODY_BYTES = String(20 * MB);

const { readBodyText, parseJsonText } = await import('../src/server/http.ts');
const { readReportHead, prepareScenarios } = await import('../src/server/ingest.ts');
const { reportSchema } = await import('../src/server/report-schema.ts');
const { dataKey } = await import('../src/server/crypto.ts');

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) {
  console.error('Run with --expose-gc (npm run bench:ingest).');
  process.exit(1);
}

const memory = (): number => {
  const m = process.memoryUsage();
  return m.heapUsed + m.external; // external includes ArrayBuffers
};

/** The body as it arrives: a stream of 64 KiB chunks. */
function requestOf(bytes: Uint8Array): Request {
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.subarray(offset, (offset += 65536)));
    },
  });
  return new Request('http://localhost/api/v1/ingest', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
}

// ---- current --------------------------------------------------------------------

async function current(bytes: Uint8Array, sample: () => void): Promise<number> {
  const body = await readBodyText(requestOf(bytes), 20 * MB);
  sample();
  const raw = parseJsonText(body.text);
  body.text = '';
  sample();
  const head = readReportHead(raw);
  sample();
  const prepared = await prepareScenarios(head.rawScenarios, { runId: 'run_bench', prefix: 'parity/org/prj/run_bench', consume: true });
  sample();
  return prepared.packed.totalBytes;
}

// ---- previous (the pipeline this replaced) -----------------------------------------

function canonicalJsonPrevious(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJsonPrevious).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonPrevious(obj[k])}`)
    .join(',')}}`;
}

async function previous(bytes: Uint8Array, sample: () => void): Promise<number> {
  // readBody: collect chunks, Buffer.concat
  const reader = requestOf(bytes).body!.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const buffer = Buffer.concat(chunks);
  sample();
  const raw = JSON.parse(buffer.toString('utf8')) as unknown;
  sample();
  const report = reportSchema.parse(raw);
  sample();
  createHash('sha256').update(canonicalJsonPrevious(raw)).digest('hex');
  sample();
  // truncateScenario's size check
  for (const scenario of report.scenarios) Buffer.byteLength(JSON.stringify(scenario));
  // packArtifacts: size again, then the group
  const groups: unknown[][] = [];
  let group: unknown[] = [];
  let size = 0;
  for (const scenario of report.scenarios) {
    const length = Buffer.byteLength(JSON.stringify(scenario));
    if (group.length > 0 && size + length > 512 * 1024) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(scenario);
    size += length;
  }
  if (group.length > 0) groups.push(group);
  sample();
  const key = await crypto.subtle.importKey('raw', new Uint8Array(dataKey().key), 'AES-GCM', false, ['encrypt']);
  let total = 0;
  const kept: Uint8Array[] = [];
  for (const [index, scenarios] of groups.entries()) {
    const iv = randomBytes(12);
    const plain = gzipSync(Buffer.from(JSON.stringify(scenarios)));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: new TextEncoder().encode(`parity/org/prj/run_bench/${index}`), tagLength: 128 },
      key,
      new Uint8Array(plain),
    );
    const blob = Buffer.concat([Buffer.from([0x50, 2, 2]), Buffer.from('k1'), iv, Buffer.from(sealed)]);
    kept.push(blob);
    total += blob.byteLength;
    sample();
  }
  return total;
}

// ---- measure --------------------------------------------------------------------------

interface Measurement {
  cpuMs: number;
  wallMs: number;
  peakBytes: number;
  storedBytes: number;
}

async function measure(pipeline: (bytes: Uint8Array, sample: () => void) => Promise<number>, bytes: Uint8Array): Promise<Measurement> {
  gc!();
  const baseline = memory();
  let peak = baseline;
  const sample = (): void => {
    peak = Math.max(peak, memory());
  };
  // Also sample whenever the event loop turns (every sealed chunk awaits WebCrypto).
  const timer = setInterval(sample, 1);
  const cpu = process.cpuUsage();
  const wall = performance.now();
  const storedBytes = await pipeline(bytes, sample);
  const wallMs = performance.now() - wall;
  const used = process.cpuUsage(cpu);
  sample();
  clearInterval(timer);
  return { cpuMs: (used.user + used.system) / 1000, wallMs, peakBytes: peak - baseline, storedBytes };
}

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
const RUNS = 7;
const rows: Record<string, string | number>[] = [];
for (const megabytes of sizes.length > 0 ? sizes : [1, 10]) {
  const report = syntheticReport(Math.floor(megabytes * MB), `bench_run_${String(megabytes).replace(/[^0-9]/g, '_')}mb`);
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  for (const [name, pipeline] of [
    ['previous', previous],
    ['current', current],
  ] as const) {
    await measure(pipeline, bytes); // warm-up (JIT, key import)
    const runs: Measurement[] = [];
    for (let i = 0; i < RUNS; i++) runs.push(await measure(pipeline, bytes));
    rows.push({
      report: `${(bytes.byteLength / MB).toFixed(2)} MB, ${report.scenarios.length} scenarios`,
      pipeline: name,
      'cpu ms (median)': Math.round(median(runs.map((r) => r.cpuMs))),
      'wall ms (median)': Math.round(median(runs.map((r) => r.wallMs))),
      'peak extra memory MB (max)': +(Math.max(...runs.map((r) => r.peakBytes)) / MB).toFixed(1),
      'stored MB': +(runs[0]!.storedBytes / MB).toFixed(2),
    });
  }
}
console.log(`Node ${process.version}, ${RUNS} runs each after one warm-up. Memory = heapUsed + external above the pre-run baseline, sampled at phase boundaries and event-loop turns.`);
console.table(rows);
