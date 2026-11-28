/**
 * npm run cf:build -w @x1991/parity-web
 *
 * Builds the Worker with @opennextjs/cloudflare and makes sure no credential
 * from a local env file ends up in the output.
 *
 * WHY THIS IS NOT JUST `opennextjs-cloudflare build`:
 * OpenNext compiles every `.env*` file it finds (including `.env.local`) into
 * `.open-next/cloudflare/next-env.mjs`, which the Worker imports to populate
 * `process.env`. That would put CLERK_SECRET_KEY, RESEND_API_KEY and friends
 * into the Worker BUNDLE — readable by anyone with access to the script, and
 * deployed with it. On Workers, configuration belongs in `vars` and secrets in
 * `wrangler secret put`; the bundle must carry neither.
 *
 * So, after the build:
 *   1. `next-env.mjs` is replaced by an empty one and any copied `.env*` file
 *      in the output is deleted;
 *   2. the whole output is scanned for credential-shaped values and for
 *      assignments to secret variable names. Anything found fails the build.
 *
 * The scan never prints a value — only the variable name and the file.
 * This script never reads `.env.local` itself.
 *
 *   --verify-only   scan an existing .open-next without building
 */
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR, OUTPUT_DIR, bin, fileSize, run, walk } from './cf-lib.mjs';

const EMPTY_ENV = 'export const production = {};\nexport const development = {};\nexport const test = {};\n';

/** Variables whose value must never appear in the build output. */
const SECRET_NAMES = [
  'CLERK_SECRET_KEY',
  'CLERK_WEBHOOK_SIGNING_SECRET',
  'RESEND_API_KEY',
  'RESEND_WEBHOOK_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'DATABASE_URL',
  'PARITY_DATA_KEY',
  'PARITY_DATA_KEYS_PREVIOUS',
  'PARITY_DEV_SESSION_SECRET',
  'R2_SECRET_ACCESS_KEY',
  'R2_ACCESS_KEY_ID',
  'CRON_SECRET',
  'POSTHOG_KEY',
];

/** `NAME = "value"`, `"NAME": "value"`, `NAME: 'value'` with a literal of 8+ characters. */
const ASSIGNMENT = new RegExp(`\\b(${SECRET_NAMES.join('|')})["']?\\s*[:=]\\s*["'\`]([^"'\`\\s]{8,})["'\`]`, 'g');

/** Credential formats of the providers this app uses, wherever they appear. */
const SHAPES = [
  ['Clerk/Stripe secret key', /\b[sr]k_(?:test|live)_[A-Za-z0-9]{24,}/g],
  ['Resend API key', /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g],
  ['webhook signing secret', /\bwhsec_[A-Za-z0-9+/=]{24,}/g],
  ['Postgres URL with a password', /\bpostgres(?:ql)?:\/\/[^\s:@/"'`]+:[^\s@/"'`]{6,}@(?!127\.0\.0\.1|localhost)[^\s"'`]+/g],
];

/** Literals that are documentation or test fixtures, not credentials. */
const isPlaceholder = (value) =>
  /^(?:<|x{3,}|example|changeme|placeholder|undefined|null|process\.env)/i.test(value) || /\$\{|\.\.\.|…|<[^>]+>/.test(value);

/** Test files are traced into the standalone output; their keys are fakes and they are never bundled into the Worker. */
const isTestFile = (file) => /[\\/](?:tests?|__tests__|fixtures)[\\/]|\.test\.[cm]?[jt]sx?$/.test(file);

function strip() {
  const removed = [];
  for (const file of walk(OUTPUT_DIR)) {
    if (/^\.env(\..*)?$/.test(path.basename(file)) || /^\.dev\.vars/.test(path.basename(file))) {
      rmSync(file);
      removed.push(path.relative(APP_DIR, file));
    }
  }
  const envModule = path.join(OUTPUT_DIR, 'cloudflare', 'next-env.mjs');
  const hadValues = existsSync(envModule) && readFileSync(envModule, 'utf8').trim() !== EMPTY_ENV.trim();
  writeFileSync(envModule, EMPTY_ENV);
  return { removed, hadValues };
}

function scan() {
  const findings = [];
  let files = 0;
  for (const file of walk(OUTPUT_DIR)) {
    if (isTestFile(file)) continue;
    // Text only; the largest generated file is the server handler (tens of MB).
    if (!/\.(?:m?js|cjs|json|html|txt|map|ts|css|vars|env|toml)$|[\\/]\.env/.test(file)) continue;
    if (fileSize(file) > 256 * 1024 * 1024) continue;
    files++;
    const text = readFileSync(file, 'utf8');
    const relative = path.relative(APP_DIR, file);
    for (const match of text.matchAll(ASSIGNMENT)) {
      if (!isPlaceholder(match[2])) findings.push({ file: relative, what: `${match[1]} is assigned a literal value` });
    }
    for (const [label, pattern] of SHAPES) {
      for (const match of text.matchAll(pattern)) {
        if (!isPlaceholder(match[0])) findings.push({ file: relative, what: `contains something shaped like a ${label}` });
      }
    }
  }
  return { findings, files };
}

function verify() {
  const envModule = path.join(OUTPUT_DIR, 'cloudflare', 'next-env.mjs');
  const { findings, files } = scan();
  if (existsSync(envModule) && readFileSync(envModule, 'utf8').trim() !== EMPTY_ENV.trim()) {
    findings.push({ file: path.relative(APP_DIR, envModule), what: 'env-file values are compiled into the Worker (run `npm run cf:build`, not `opennextjs-cloudflare build`)' });
  }
  if (findings.length > 0) {
    const unique = [...new Set(findings.map((f) => `  ${f.file}: ${f.what}`))];
    console.error(`\ncf:build: REFUSING this build — credentials in the output (${unique.length}):\n${unique.join('\n')}`);
    console.error('\nValues are not shown. Remove them from the build inputs; secrets belong in `wrangler secret put`.');
    process.exit(1);
  }
  console.log(`cf:build: scanned ${files} files in .open-next — no credential values, no assignments to secret names.`);
  for (const name of ['CLERK_SECRET_KEY', 'RESEND_API_KEY']) {
    console.log(`cf:build:   ${name}: no value in the output`);
  }
}

if (!process.argv.includes('--verify-only')) {
  // Wrangler would otherwise fall back to .env / .env.local when no .dev.vars exists.
  try {
    run(bin('opennextjs-cloudflare'), ['build'], { env: { ...process.env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', WRANGLER_SEND_METRICS: 'false' } });
  } catch (err) {
    console.error(`\ncf:build: the OpenNext build failed (${err instanceof Error ? err.message : 'unknown'}). See the output above; .open-next may be incomplete.`);
    process.exit(1);
  }
  // Prerendered pages are served from Workers static assets (open-next.config.ts).
  // OpenNext copies them there only in its own deploy/preview commands, which this
  // project does not use, so do the same copy here: .open-next/cache → assets/cdn-cgi/_next_cache
  // (paths under cdn-cgi/ are readable by the Worker only, never by a browser).
  const prerendered = path.join(OUTPUT_DIR, 'cache');
  if (existsSync(prerendered)) cpSync(prerendered, path.join(OUTPUT_DIR, 'assets', 'cdn-cgi', '_next_cache'), { recursive: true });
  const { removed, hadValues } = strip();
  console.log(`\ncf:build: emptied .open-next/cloudflare/next-env.mjs${hadValues ? ' (OpenNext had compiled env-file values into it)' : ''}.`);
  for (const file of removed) console.log(`cf:build: removed ${file}`);
}
if (!existsSync(OUTPUT_DIR)) {
  console.error('cf:build: .open-next does not exist — nothing to verify');
  process.exit(1);
}
verify();
