/**
 * Retention and purging. Runs older than the project's retention (bounded by
 * the plan) are deleted together with their scenario rows and their artifacts
 * in the blob store. Also purges the product data of deleted organisations,
 * old webhook ids and finished outbox rows, and is the only place that deletes
 * audit entries (optional, PARITY_AUDIT_RETENTION_DAYS).
 */
import { drainBlobPurgeQueue, enqueueRunsBlobPurge } from './artifacts.ts';
import { recordAudit } from './audit.ts';
import { exec, query, tx } from './db.ts';
import { effectiveRetentionDays } from './entitlements.ts';
import { PRODUCT } from './env.ts';
import { purgeOldCounters } from './quotas.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PurgeResult {
  runs_deleted: number;
  orgs_purged: number;
  blobs_purged: number;
  audit_deleted: number;
}

/** Deletes every Parity row of organisations whose purge is due. The shared x1991 mirror row stays (soft-deleted). */
async function purgeDeletedOrgs(now: number): Promise<number> {
  const due = await query<{ org_id: string }>(
    'SELECT org_id FROM parity.org_purges WHERE purged_at IS NULL AND purge_after <= $1 ORDER BY purge_after LIMIT 20',
    [now],
  );
  let purged = 0;
  for (const { org_id: orgId } of due) {
    await tx(async () => {
      // Never purge an organisation that is not (or no longer) deleted.
      const deleted = await query('SELECT 1 FROM x1991.organizations WHERE id = $1 AND deleted_at IS NOT NULL FOR UPDATE', [orgId]);
      if (deleted.length === 0) {
        await exec('DELETE FROM parity.org_purges WHERE org_id = $1', [orgId]);
        return;
      }
      await enqueueRunsBlobPurge('r.project_id IN (SELECT id FROM parity.projects WHERE org_id = $1)', [orgId]);
      await exec('DELETE FROM parity.projects WHERE org_id = $1', [orgId]); // tokens, runs, scenarios, reviews, subscriptions cascade
      await exec('DELETE FROM parity.member_roles WHERE org_id = $1', [orgId]);
      await exec('DELETE FROM parity.org_settings WHERE org_id = $1', [orgId]);
      await exec('DELETE FROM x1991.subscriptions WHERE org_id = $1 AND product = $2', [orgId, PRODUCT]);
      await exec('UPDATE parity.org_purges SET purged_at = $2 WHERE org_id = $1', [orgId, now]);
      await recordAudit({ orgId, action: 'org.purge', targetType: 'org', targetId: orgId, at: now });
      purged++;
    });
  }
  return purged;
}

export async function purgeExpired(options: { projectId?: string; now?: number } = {}): Promise<PurgeResult> {
  const now = options.now ?? Date.now();
  const projects = await query<{ id: string; org_id: string; retention_days: number | null; plan: string }>(
    `SELECT p.id, p.org_id, p.retention_days, COALESCE(s.plan, 'free') AS plan
       FROM parity.projects p
       LEFT JOIN x1991.subscriptions s ON s.org_id = p.org_id AND s.product = '${PRODUCT}'
      ${options.projectId ? 'WHERE p.id = $1' : ''}`,
    options.projectId ? [options.projectId] : [],
  );
  const result: PurgeResult = { runs_deleted: 0, orgs_purged: 0, blobs_purged: 0, audit_deleted: 0 };

  for (const project of projects) {
    // The plan bounds the project's own setting (see entitlements.ts).
    const days = effectiveRetentionDays(project.plan, project.retention_days);
    const cutoff = now - days * DAY_MS;
    await tx(async () => {
      await enqueueRunsBlobPurge('r.project_id = $1 AND r.created_at < $2', [project.id, cutoff]);
      // Scenario and difference rows go with the run (ON DELETE CASCADE).
      const deleted = await exec('DELETE FROM parity.runs WHERE project_id = $1 AND created_at < $2', [project.id, cutoff]);
      if (deleted > 0) {
        result.runs_deleted += deleted;
        await recordAudit({
          orgId: project.org_id,
          projectId: project.id,
          action: 'retention.purge',
          targetType: 'project',
          targetId: project.id,
          metadata: { runs_deleted: deleted, retention_days: days },
          at: now,
        });
      }
    });
  }

  if (!options.projectId) {
    result.orgs_purged = await purgeDeletedOrgs(now);
    await exec('DELETE FROM x1991.webhook_events WHERE received_at < $1', [now - 90 * DAY_MS]);
    await exec(
      `DELETE FROM x1991.email_outbox WHERE product = $1 AND updated_at < $2 AND status NOT IN ('queued', 'sending')`,
      [PRODUCT, now - 90 * DAY_MS],
    );
    await purgeOldCounters(now);
    const auditDays = Number(process.env.PARITY_AUDIT_RETENTION_DAYS);
    if (Number.isFinite(auditDays) && auditDays > 0) {
      result.audit_deleted = await exec('DELETE FROM parity.audit_log WHERE created_at < $1', [now - auditDays * DAY_MS]);
    }
  }
  result.blobs_purged = await drainBlobPurgeQueue();
  return result;
}
