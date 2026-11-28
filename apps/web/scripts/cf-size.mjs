/**
 * npm run cf:size -w @x1991/parity-web
 *
 * How big is the Worker, and what is in it. Needs a finished `npm run cf:build`.
 * Runs `wrangler deploy --dry-run` (nothing is uploaded, no account is needed),
 * gzips the result the way Cloudflare measures it, and attributes the bytes of
 * the server bundle to npm packages using the metafile OpenNext writes.
 *
 * Limits (compressed size of the Worker): 3 MB on the Workers Free plan,
 * 10 MB on Workers Paid.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { APP_DIR, OUTPUT_DIR, WRANGLER_ENV, bin, capture } from './cf-lib.mjs';

const MB = 1024 * 1024;
const mb = (bytes) => `${(bytes / MB).toFixed(2)} MB`;
const outdir = path.join(APP_DIR, '.wrangler', 'size');

if (!existsSync(path.join(OUTPUT_DIR, 'worker.js'))) {
  console.error('cf:size: .open-next/worker.js is missing — run `npm run cf:build` first');
  process.exit(1);
}

function measure(minify) {
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  const args = ['deploy', '--dry-run', '--env', WRANGLER_ENV, '--outdir', outdir, ...(minify ? ['--minify'] : [])];
  const out = capture(bin('wrangler'), args, { env: { ...process.env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', WRANGLER_SEND_METRICS: 'false' }, maxBuffer: 64 * MB });
  if (out === null) {
    console.error('cf:size: `wrangler deploy --dry-run` failed');
    process.exit(1);
  }
  let raw = 0;
  let gzip = 0;
  const modules = [];
  for (const name of readdirSync(outdir)) {
    const file = path.join(outdir, name);
    if (!statSync(file).isFile() || name.endsWith('.map') || name.endsWith('.md') || name.endsWith('.json')) continue;
    const bytes = readFileSync(file);
    const compressed = gzipSync(bytes, { level: 9 }).byteLength;
    raw += bytes.byteLength;
    gzip += compressed;
    // Everything except worker.js is a module attached as-is (WebAssembly, fonts): name is <hash>-<file>.
    if (name !== 'worker.js') modules.push({ name: name.replace(/^[0-9a-f]{40}-/, ''), raw: bytes.byteLength, gzip: compressed });
  }
  const reported = /Total Upload:\s*([\d.]+)\s*KiB\s*\/\s*gzip:\s*([\d.]+)\s*KiB/.exec(out);
  return { raw, gzip, modules, wranglerGzip: reported ? Number(reported[2]) * 1024 : null };
}

/** Bytes each npm package contributes to the server bundle (after tree shaking, before gzip). */
function contributors() {
  const metaFile = path.join(OUTPUT_DIR, 'server-functions', 'default', 'apps', 'web', 'handler.mjs.meta.json');
  if (!existsSync(metaFile)) return null;
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
  const output = Object.values(meta.outputs).find((o) => o.inputs && Object.keys(o.inputs).length > 100) ?? Object.values(meta.outputs)[0];
  const groups = new Map();
  for (const [input, info] of Object.entries(output.inputs)) {
    const bytes = info.bytesInOutput ?? 0;
    const match = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input.split('node_modules/').length > 1 ? `node_modules/${input.split('node_modules/').pop()}` : '');
    let group;
    if (match) group = match[1];
    else if (input.includes('.next/server/chunks')) group = '(Next.js server chunks: app code and what Turbopack bundled into it)';
    else if (input.includes('.next/')) group = '(other .next output)';
    else group = '(OpenNext glue and app files)';
    const entry = groups.get(group) ?? { bytes: 0, gzip: 0 };
    entry.bytes += bytes;
    // Estimate: the source file's own gzip ratio applied to the bytes that survived tree shaking.
    const source = [path.resolve(APP_DIR, input), path.resolve(APP_DIR, '..', '..', input), path.resolve(path.dirname(metaFile), input)].find((candidate) => existsSync(candidate));
    if (source && bytes > 0) {
      const content = readFileSync(source);
      entry.gzip += content.byteLength === 0 ? 0 : (gzipSync(content).byteLength * bytes) / content.byteLength;
    } else entry.gzip += bytes * 0.25;
    groups.set(group, entry);
  }
  return { total: output.bytes, groups: [...groups.entries()].sort((a, b) => b[1].bytes - a[1].bytes) };
}

/** The Turbopack server chunks themselves, largest first, with a hint of what is inside. */
function chunks() {
  const dir = path.join(OUTPUT_DIR, 'server-functions', 'default', 'apps', 'web', '.next', 'server', 'chunks');
  if (!existsSync(dir)) return [];
  const files = [];
  const visit = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  visit(dir);
  return files
    .map((file) => {
      const text = readFileSync(file, 'utf8');
      const packages = new Map();
      for (const match of text.matchAll(/node_modules\/((?:@[^/"'\s]+\/)?[^/"'\s]+)\//g)) packages.set(match[1], (packages.get(match[1]) ?? 0) + 1);
      const top = [...packages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name);
      return { file: path.relative(dir, file), bytes: text.length, gzip: gzipSync(text).byteLength, top };
    })
    .sort((a, b) => b.gzip - a.gzip);
}

const plain = measure(false);
const minified = measure(true);
rmSync(outdir, { recursive: true, force: true });

console.log('Worker size (wrangler deploy --dry-run, environment "%s")', WRANGLER_ENV);
console.log(`  as configured:   ${mb(plain.raw)} raw, ${mb(plain.gzip)} gzip${plain.wranglerGzip ? ` (wrangler reports ${mb(plain.wranglerGzip)})` : ''}`);
console.log(`  with --minify:   ${mb(minified.raw)} raw, ${mb(minified.gzip)} gzip${minified.wranglerGzip ? ` (wrangler reports ${mb(minified.wranglerGzip)})` : ''}`);
console.log(`  limits:          3 MB gzip on Workers Free, 10 MB gzip on Workers Paid`);
if (plain.modules.length > 0) {
  console.log('\nAttached modules (not JavaScript; `next/og` brings resvg, yoga and a font):');
  for (const module of plain.modules) console.log(`  ${mb(module.raw).padStart(9)} raw  ${mb(module.gzip).padStart(9)} gzip  ${module.name}`);
}

const breakdown = contributors();
if (breakdown) {
  console.log(`\nServer bundle (handler.mjs, ${mb(breakdown.total)} before gzip) by origin:`);
  console.log('        raw  share   est. gzip');
  for (const [name, { bytes, gzip }] of breakdown.groups.slice(0, 14)) {
    console.log(`  ${mb(bytes).padStart(9)}  ${(100 * bytes / breakdown.total).toFixed(1).padStart(5)}%  ${mb(gzip).padStart(9)}  ${name}`);
  }
  const shiki = breakdown.groups.filter(([name]) => name === 'shiki' || name.startsWith('@shikijs/') || name.startsWith('oniguruma'));
  const shikiGzip = shiki.reduce((n, [, g]) => n + g.gzip, 0);
  console.log(`\n  shiki and its grammars, themes and regex engine: ${mb(shiki.reduce((n, [, g]) => n + g.bytes, 0))} raw, about ${mb(shikiGzip)} gzip`);
  console.log(`  → without them the Worker would be about ${mb(plain.gzip - shikiGzip)} gzip (${mb(minified.gzip - shikiGzip)} with --minify)`);
}
const list = chunks();
if (list.length > 0) {
  const total = list.reduce((n, c) => n + c.gzip, 0);
  console.log(`\nNext.js server chunks, largest first (${list.length} files, ${mb(total)} gzip in total):`);
  for (const chunk of list.slice(0, 12)) console.log(`  ${mb(chunk.gzip).padStart(9)} gzip  ${mb(chunk.bytes).padStart(9)} raw  ${chunk.file}${chunk.top.length ? `  [${chunk.top.join(', ')}]` : ''}`);
  const shiki = list.filter((c) => c.top.some((name) => name.startsWith('@shikijs') || name === 'shiki'));
  if (shiki.length > 0) console.log(`\n  chunks that mention shiki packages: ${shiki.length} files, ${mb(shiki.reduce((n, c) => n + c.gzip, 0))} gzip`);
}
