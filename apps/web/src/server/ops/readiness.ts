/**
 * Readiness: may this instance take traffic?
 *
 * `GET /api/health` stays the liveness probe (the process answers and the
 * database is reachable). Readiness asks more: the schema this build needs is
 * present, the settings a production build cannot run without are there, and
 * the configuration does not point at another environment's resources.
 *
 * The response says WHICH of the four checks failed and nothing else: no
 * variable names, no hostnames, no versions, no migration names, no provider.
 * The detail goes to the log (names of settings only, never their values),
 * where an operator can read it and a visitor cannot.
 */
import { query } from '../db.ts';
import { config } from '../env.ts';
import { checkEnvironment } from './environment.ts';
import { EXPECTED_MIGRATIONS } from './schema.ts';

export type CheckState = 'ok' | 'failed';

export interface Readiness {
  ready: boolean;
  checks: { database: CheckState; schema: CheckState; configuration: CheckState; environment: CheckState };
}

async function recordedMigrations(): Promise<Set<string>> {
  const rows = await query<{ name: string }>('SELECT name FROM x1991.schema_migrations UNION ALL SELECT name FROM parity.schema_migrations');
  return new Set(rows.map((r) => r.name));
}

/** Names of required production settings that are missing. Never their values. */
export function missingProductionSettings(env: Record<string, string | undefined> = process.env): string[] {
  const required = ['PARITY_DATA_KEY', 'PARITY_APP_URL', 'PARITY_ENVIRONMENT', 'CLERK_SECRET_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'];
  return required.filter((name) => !env[name]?.trim());
}

export async function checkReadiness(): Promise<Readiness> {
  const checks: Readiness['checks'] = { database: 'ok', schema: 'ok', configuration: 'ok', environment: 'ok' };
  const notes: string[] = [];

  try {
    await query('SELECT 1 AS ok');
  } catch {
    checks.database = 'failed';
    notes.push('database: not reachable');
  }

  if (checks.database === 'ok') {
    try {
      const recorded = await recordedMigrations();
      // A database that is AHEAD of this build is fine (a Worker rolled back onto a newer,
      // backward-compatible schema). One that is behind is not.
      const missing = EXPECTED_MIGRATIONS.filter((name) => !recorded.has(name));
      if (missing.length > 0) {
        checks.schema = 'failed';
        notes.push(`schema: ${missing.length} migration(s) not applied, first ${missing[0]}`);
      }
    } catch {
      checks.schema = 'failed';
      notes.push('schema: migration records could not be read');
    }
  } else {
    checks.schema = 'failed';
  }

  if (config.isStrictProduction) {
    const missing = missingProductionSettings();
    if (missing.length > 0) {
      checks.configuration = 'failed';
      notes.push(`configuration: missing ${missing.join(', ')}`);
    }
    try {
      void config.authMode;
      void config.billingProvider;
    } catch (err) {
      checks.configuration = 'failed';
      notes.push(`configuration: ${err instanceof Error ? err.message : 'invalid'}`);
    }
  }

  const problems = checkEnvironment(process.env);
  if (problems.length > 0) {
    checks.environment = 'failed';
    notes.push(`environment: ${problems.map((p) => `${p.code} (${p.subject})`).join(', ')}`);
  }

  const ready = Object.values(checks).every((state) => state === 'ok');
  if (!ready) console.error(`[parity] not ready — ${notes.join('; ')}`);
  return { ready, checks };
}
