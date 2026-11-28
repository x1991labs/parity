/**
 * npm run purge -w @x1991/parity-web
 *
 * Deletes runs past their retention (bounded by each organisation's plan)
 * with their artifacts, purges the product data of deleted organisations,
 * trims old webhook ids / finished outbox rows and — only when
 * PARITY_AUDIT_RETENTION_DAYS is set — old audit entries. Safe to run from
 * cron; `POST /api/internal/cron` does the same plus sending due email.
 */
import { describeDatabase, loadEnv } from './_env.ts';

loadEnv();
const { closeDb } = await import('../src/server/db.ts');
const { purgeExpired } = await import('../src/server/retention.ts');

try {
  console.log(`Database: ${describeDatabase()}`);
  const result = await purgeExpired();
  console.log(`Runs deleted:          ${result.runs_deleted}`);
  console.log(`Organisations purged:  ${result.orgs_purged}`);
  console.log(`Artifact sets deleted: ${result.blobs_purged}`);
  console.log(`Audit entries deleted: ${result.audit_deleted}`);
} catch (err) {
  console.error('Purge failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await closeDb();
}
