/**
 * npm run seed -w @x1991/parity-web [-- --org <clerk org id>] [--new-token]
 *
 * Demo data, written through the same domain functions the API uses:
 *
 *   default (local identity mode / PGlite or any DATABASE_URL):
 *     - organisation "Acme (demo data)" on the Team plan with three fake
 *       people (admin, member, viewer-by-override)
 *     - a second organisation, to demonstrate tenant isolation
 *     - project "shop-api", a project token, every report in
 *       fixtures/reports/*.json ingested through the real ingest path
 *       (six synthetic reports when that directory is empty), some reviews,
 *       one notification subscription
 *
 *   --org <clerk org id>: attaches the demo project to an existing Clerk
 *     organisation instead of creating fake people.
 *
 * Safe to run repeatedly. Never runs in production. Sends no email.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describeDatabase, loadEnv } from './_env.ts';

loadEnv();
const { authFromSession, effectiveRole } = await import('../src/server/access.ts');
type AuthContext = import('../src/server/access.ts').AuthContext;
type TokenAuth = import('../src/server/tokens.ts').TokenAuth;
const { DEV_IDENTITIES, sessionFromDevData } = await import('../src/server/adapters/identity/local.ts');
const { flushBackground } = await import('../src/server/background.ts');
const { setSubscription } = await import('../src/server/billing.ts');
const { closeDb, exec, maybeOne, query } = await import('../src/server/db.ts');
const { demoReports } = await import('../src/server/demo-data.ts');
const { config } = await import('../src/server/env.ts');
const { ingestReport } = await import('../src/server/ingest.ts');
const { loadOrg, upsertOrganization } = await import('../src/server/platform.ts');
const { createProject } = await import('../src/server/projects.ts');
const { applyReviewsAt } = await import('../src/server/reviews.ts');
const { authenticateToken, createToken } = await import('../src/server/tokens.ts');

const ORIGIN = config.appUrl ?? 'http://localhost:3000';
const log = (line = ''): void => console.log(line);

function arg(name: string): string | null {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  return value && !value.startsWith('--') ? value : null;
}

/** A fake person, mirrored exactly as a sign-in through /api/dev/session would. */
function devAuth(key: string): Promise<AuthContext> {
  const identity = DEV_IDENTITIES.find((i) => i.key === key)!;
  return authFromSession(sessionFromDevData({ user: identity.user, org: identity.org, role: identity.role, iat: Date.now() }), 'local');
}

async function ensureProject(auth: AuthContext, slug: string, body: Record<string, unknown>): Promise<{ id: string; created: boolean }> {
  const existing = await maybeOne<{ id: string }>('SELECT id FROM parity.projects WHERE org_id = $1 AND slug = $2', [auth.org!.id, slug]);
  if (existing) return { id: existing.id, created: false };
  return { id: (await createProject(auth, auth.org!.id, { slug, ...body })).id, created: true };
}

/** The plaintext of a token cannot be recovered; a new one is minted on first run or with --new-token. */
async function ensureToken(auth: AuthContext, projectId: string, forceNew: boolean): Promise<{ tokenAuth: TokenAuth; secret: string | null; prefix: string }> {
  const existing = await maybeOne<{ prefix: string }>(
    "SELECT prefix FROM parity.project_tokens WHERE project_id = $1 AND revoked_at IS NULL AND name IN ('demo-ci', 'seed-internal') ORDER BY created_at LIMIT 1",
    [projectId],
  );
  const shown = !existing || forceNew ? await createToken(auth, auth.org!.id, projectId, { name: 'demo-ci' }) : null;
  // Ingestion needs a TokenAuth; mint a short-lived internal token for this run only.
  const internal = await createToken(auth, auth.org!.id, projectId, { name: 'seed-internal' });
  const tokenAuth = await authenticateToken(internal.secret);
  if (!tokenAuth) throw new Error('could not authenticate the seed token');
  return { tokenAuth, secret: shown?.secret ?? null, prefix: shown?.token.prefix ?? existing!.prefix };
}

interface Loaded {
  label: string;
  report: unknown;
}

function loadReports(): { source: string; reports: Loaded[] } {
  const dir = path.resolve('fixtures', 'reports');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  if (files.length > 0) {
    return {
      source: `${files.length} report(s) from fixtures/reports/`,
      reports: files.map((file) => ({ label: file, report: JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as unknown })),
    };
  }
  return {
    source: 'six synthetic reports (fixtures/reports/ is empty)',
    reports: demoReports().map((report) => ({ label: `PR #${report.run.git?.pull_request} ${report.run.id}`, report })),
  };
}

async function ingestAll(tokenAuth: TokenAuth, reports: Loaded[]): Promise<string[]> {
  const runIds: string[] = [];
  for (const { label, report } of reports) {
    const reportRunId = (report as { run?: { id?: unknown } } | null)?.run?.id;
    const startedAt = Date.parse(String((report as { run?: { started_at?: unknown } } | null)?.run?.started_at));
    // Synthetic reports are dated relative to "now", so a re-run would differ in bytes. A run that is already there is left alone.
    const existing =
      typeof reportRunId === 'string'
        ? await maybeOne<{ id: string }>('SELECT id FROM parity.runs WHERE project_id = $1 AND report_run_id = $2', [tokenAuth.project.id, reportRunId])
        : undefined;
    if (existing) {
      runIds.push(existing.id);
      log(`  = ${label} (already ingested)`);
      continue;
    }
    try {
      const result = await ingestReport(tokenAuth, report, {
        origin: ORIGIN,
        notify: false, // demo runs never email anyone
        // Backdate to when the run happened, but never beyond what retention keeps.
        ingestedAt: Number.isNaN(startedAt) ? undefined : Math.max(startedAt, Date.now() - 80 * 24 * 3_600_000),
      });
      runIds.push(result.body.run.id);
      log(`  + ${label} → ${result.body.run.url}`);
    } catch (err) {
      log(`  ! ${label} skipped: ${err instanceof Error ? err.message : 'invalid report'}`);
    }
  }
  return runIds;
}

/** Classifies some differences so the review UI has every state to show. */
async function seedReviews(reviewers: AuthContext[], runIds: string[]): Promise<number> {
  let written = 0;
  const notes: Record<string, string> = {
    intentional: 'Expected: matches the change described in the pull request.',
    regression: 'Not intended. Fix before merging.',
    nondeterministic: 'Varies between baseline runs too; candidate for an ignore rule.',
  };
  for (const [index, runId] of runIds.entries()) {
    if (index === runIds.length - 1 && runIds.length > 1) continue; // leave the newest run for the visitor to review
    const run = await maybeOne<{ started_at: number }>('SELECT started_at FROM parity.runs WHERE id = $1', [runId]);
    const differences = await query<{ scenario_id: string; difference_id: string; kind: string; path: string }>(
      'SELECT d.scenario_id, d.difference_id, d.kind, d.path FROM parity.run_differences d WHERE d.run_id = $1 ORDER BY d.scenario_id, d.difference_id',
      [runId],
    );
    if (!run || differences.length === 0) continue;
    const items = differences
      .filter((_d, i) => i % 3 !== 2) // roughly two thirds reviewed; the rest stay unreviewed
      .map((d) => {
        const classification = d.kind === 'status_changed' || d.kind === 'type_changed' ? 'regression' : /stock/.test(d.path) ? 'nondeterministic' : 'intentional';
        return { scenario_id: d.scenario_id, difference_id: d.difference_id, classification, note: notes[classification]! } as const;
      });
    if (items.length === 0) continue;
    const reviewer = reviewers[index % reviewers.length]!;
    const at = Math.min(Date.now(), run.started_at + 45 * 60_000);
    const result = await applyReviewsAt(reviewer, reviewer.org!.id, runId, [...items], at);
    written += result.results.filter((r) => r.changed).length;
  }
  return written;
}

async function seedProject(admin: AuthContext, reviewers: AuthContext[], forceNewToken: boolean): Promise<void> {
  const org = admin.org!;
  const project = await ensureProject(admin, 'shop-api', {
    name: 'shop-api',
    repository_url: 'https://github.com/x1991labs/parity',
    description: 'Demo project: a small shop API compared across pull requests.',
    environments: {
      baseline: { label: 'staging (main)', url: 'https://shop-api.staging.example.com', notes: 'Deployed from main on every merge.' },
      candidate: { label: 'PR preview', notes: 'One preview deployment per pull request.' },
    },
  });
  log(`Project:   shop-api (${project.id})${project.created ? '' : ' — already existed'}`);
  const token = await ensureToken(admin, project.id, forceNewToken);

  const { source, reports } = loadReports();
  log(`Reports:   ${source}`);
  const runIds = await ingestAll(token.tokenAuth, reports);
  await exec("UPDATE parity.project_tokens SET revoked_at = $2 WHERE project_id = $1 AND name = 'seed-internal' AND revoked_at IS NULL", [project.id, Date.now()]);
  const reviews = await seedReviews(reviewers, runIds);
  log(`Reviews:   ${reviews} classification(s) written`);

  await exec(
    `INSERT INTO parity.notification_subscriptions (id, project_id, user_id, email, event, created_at)
     SELECT 'sub_' || substr(md5($1 || $2), 1, 16), $1, $2, $3, 'run_failed', $4 WHERE $3 <> ''
     ON CONFLICT (project_id, user_id, event) DO NOTHING`,
    [project.id, admin.user.id, admin.user.email, Date.now()],
  );
  if (admin.user.email) log(`Notify:    ${admin.user.email} is subscribed to failed runs of shop-api`);

  log();
  log(`Open:      ${ORIGIN}/app/projects/shop-api   (workspace: ${org.name})`);
  if (token.secret) {
    log(`Token:     ${token.secret}`);
    log('           (shown once — use it as PARITY_TOKEN to upload reports to this project)');
  } else {
    log(`Token:     ${token.prefix}… (already created; pass --new-token to mint another)`);
  }
}

async function main(): Promise<void> {
  if (config.isProduction) throw new Error('The seed script does not run in production');
  const targetOrg = arg('--org');
  const forceNewToken = process.argv.includes('--new-token');
  log(`Database:  ${describeDatabase()}`);
  log(`Auth mode: ${config.authMode}`);
  log(`Blobs:     ${config.blobStore}`);
  log();

  if (targetOrg) {
    if (!/^org_[A-Za-z0-9_]{1,60}$/.test(targetOrg)) throw new Error('--org must be a Clerk organisation id (org_…)');
    // The mirror row normally appears on first sign-in; create a placeholder if this runs first.
    await upsertOrganization({ id: targetOrg, slug: null, name: targetOrg }, { overwrite: false });
    await setSubscription(targetOrg, { plan: 'team', status: 'active', seats: 5, provider: 'local' }, { source: 'seed' });
    const org = await loadOrg(targetOrg);
    if (!org) throw new Error(`Organisation ${targetOrg} is deleted`);
    log(`Org:       ${org.name} (${org.id}) — existing Clerk organisation, set to the Team plan`);
    // Acts as the system: no fake person is added to a real organisation.
    const system: AuthContext = { mode: config.authMode, user: { id: 'seed', email: '', name: 'Seed script' }, org, providerRole: 'org:admin', role: 'admin' };
    await seedProject(system, [system], forceNewToken);
    return;
  }

  if (config.authMode !== 'local') {
    log('Note: the server is in Clerk mode, so the fake people below cannot sign in.');
    log('      Use `--org <clerk org id>` to attach the demo project to a real organisation.');
    log();
  }
  let admin = await devAuth('admin');
  await setSubscription(admin.org!.id, { plan: 'team', status: 'active', seats: 5, provider: 'local' }, { source: 'seed' });
  admin = await devAuth('admin'); // re-read with the Team plan
  const member = await devAuth('member');
  let viewer = await devAuth('viewer');
  await exec(
    `INSERT INTO parity.member_roles (org_id, user_id, role, updated_by, updated_at) VALUES ($1, $2, 'viewer', $3, $4)
     ON CONFLICT (org_id, user_id) DO NOTHING`,
    [admin.org!.id, viewer.user.id, admin.user.id, Date.now()],
  );
  viewer = await devAuth('viewer');
  log(`Org:       ${admin.org!.name} (${admin.org!.id}, /${admin.org!.slug}) — Team plan`);
  for (const person of [admin, member, viewer]) {
    log(`  ${person.user.name.padEnd(13)} ${person.user.email.padEnd(28)} Clerk role ${String(person.providerRole).padEnd(11)} → Parity ${effectiveRole(person.providerRole, null) === person.role ? person.role : `${person.role} (override)`}`);
  }

  // A second tenant with its own data: nothing of it is ever visible from Acme, and vice versa.
  const outsider = await devAuth('outsider');
  const other = await ensureProject(outsider, 'internal-api', { name: 'internal-api', description: 'Belongs to another organisation.' });
  log(`Org:       ${outsider.org!.name} (${outsider.org!.id}, /${outsider.org!.slug}) — Free plan, project internal-api (${other.id})`);
  log(`  ${outsider.user.name.padEnd(13)} ${outsider.user.email.padEnd(28)} Clerk role ${String(outsider.providerRole).padEnd(11)} → Parity ${outsider.role}`);
  log();

  await seedProject(admin, [admin, member], forceNewToken);
  if (config.authMode === 'local') {
    log();
    log('Sign in:   POST /api/dev/session  {"user":"admin"}   (also: member, viewer, outsider)');
  }
}

try {
  await main();
  await flushBackground();
} catch (err) {
  console.error('Seed failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await closeDb();
}
