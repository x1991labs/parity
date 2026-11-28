/**
 * npm run env:check -w @x1991/parity-web -- <staging|production> [--runtime]
 *
 * Refuses (exit 1) when the configuration for the named environment points at
 * the other environment's resources, or cannot be shown not to. Checked:
 *
 *   - wrangler.jsonc `env.<name>`: Worker name, bucket, queues, Hyperdrive id,
 *     PARITY_ENVIRONMENT, and that nothing is shared with another environment;
 *   - the process environment (what an operator has exported for a migration,
 *     or what CI injects for a deploy): PARITY_ENVIRONMENT, PARITY_APP_URL,
 *     DATABASE_URL, R2_BUCKET, Clerk keys, Stripe key, forbidden switches.
 *
 * `--runtime` checks the process environment only (no wrangler.jsonc).
 *
 * It never reads .env.local or .dev.vars, and never prints the value of a
 * credential: problems name the variable and say what is wrong with it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { checkEnvironment, checkWrangler, isUnprovisioned, stripJsonComments, type DeployedEnvironment, type Problem, type WranglerConfig } from '../src/server/ops/environment.ts';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
if (target !== 'staging' && target !== 'production') {
  console.error('usage: check-env.ts <staging|production> [--runtime]');
  process.exit(2);
}
const name = target as DeployedEnvironment;
const problems: Problem[] = [];

if (!args.includes('--runtime')) {
  const file = path.resolve(import.meta.dirname, '..', 'wrangler.jsonc');
  const wrangler = JSON.parse(stripJsonComments(readFileSync(file, 'utf8'))) as WranglerConfig;
  problems.push(...checkWrangler(wrangler, name));
  // What the Worker will be given as plain vars is part of its configuration.
  const vars = wrangler.env?.[name]?.vars ?? {};
  problems.push(...checkEnvironment({ NODE_ENV: 'production', ...vars }, { expect: name }).filter((p) => !problems.some((q) => q.subject === p.subject && q.message === p.message)));
}
// Only what the operator actually exported: an unset variable is not a problem here.
const exported = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PARITY_|DATABASE_URL$|R2_|CLERK_|NEXT_PUBLIC_CLERK_|STRIPE_)/.test(key)));
if (Object.keys(exported).length > 0 || args.includes('--runtime')) {
  problems.push(...checkEnvironment({ PARITY_ENVIRONMENT: name, ...exported }, { expect: name, strict: args.includes('--runtime') }));
}

if (problems.length === 0) {
  console.log(`env:check ${name}: ok — nothing points at another environment.`);
  process.exit(0);
}
const missing = problems.filter(isUnprovisioned);
const wrong = problems.filter((p) => !isUnprovisioned(p));
console.error(`env:check ${name}: REFUSED (${problems.length} problem${problems.length === 1 ? '' : 's'})`);
for (const p of wrong) console.error(`  wrong        ${p.subject}: ${p.message}`);
for (const p of missing) console.error(`  not created  ${p.subject}: ${p.message}`);
if (wrong.length === 0) console.error(`The ${name} environment has not been provisioned yet. Nothing is mis-pointed; there is nothing to deploy to.`);
process.exit(1);
