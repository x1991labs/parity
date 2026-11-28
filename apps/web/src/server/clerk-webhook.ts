/**
 * `POST /api/clerk/webhook` — keeps the x1991 mirror and Parity's role
 * overrides in step with Clerk. Verified with Clerk's own `verifyWebhook`
 * (Standard Webhooks signature, CLERK_WEBHOOK_SIGNING_SECRET); idempotent
 * through x1991.webhook_events (keyed by the `svix-id` delivery id).
 */
import { exec, tx } from './db.ts';
import { config } from './env.ts';
import { HttpError, tooLarge } from './errors.ts';
import { registrationAllowed } from './gates.ts';
import { claimWebhookEvent, upsertMembership, upsertOrganization, upsertUser } from './platform.ts';

export interface ClerkEvent {
  type: string;
  data: Record<string, unknown>;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

function userFields(data: Record<string, unknown>): { id: string; email: string; name: string } {
  const emails = Array.isArray(data.email_addresses) ? (data.email_addresses as Record<string, unknown>[]) : [];
  const primary = emails.find((e) => e.id === data.primary_email_address_id) ?? emails[0];
  const name = [str(data.first_name), str(data.last_name)].filter(Boolean).join(' ') || str(data.username);
  return { id: str(data.id), email: str(primary?.email_address), name };
}

/** Removes a person's Parity footprint in one organisation (or all, when orgId is null). */
async function forgetMember(userId: string, orgId: string | null): Promise<void> {
  const org = orgId === null ? '' : ' AND org_id = $2';
  const params = orgId === null ? [userId] : [userId, orgId];
  await exec(`DELETE FROM parity.member_roles WHERE user_id = $1${org}`, params);
  await exec(
    `DELETE FROM parity.notification_subscriptions WHERE user_id = $1${
      orgId === null ? '' : ' AND project_id IN (SELECT id FROM parity.projects WHERE org_id = $2)'
    }`,
    params,
  );
  await exec(`DELETE FROM x1991.memberships WHERE user_id = $1${org}`, params);
}

export async function applyClerkEvent(event: ClerkEvent, deliveryId: string): Promise<{ received: true; duplicate: boolean; handled: boolean }> {
  return tx(async () => {
    if (!(await claimWebhookEvent('clerk', deliveryId, event.type))) return { received: true, duplicate: true, handled: false };
    const data = event.data ?? {};
    const now = Date.now();
    let handled = true;
    switch (event.type) {
      case 'user.created':
      case 'user.updated': {
        const user = userFields(data);
        if (user.id) {
          // Registration closed: keep people we already know up to date, create nobody.
          if (registrationAllowed(user.email)) await upsertUser(user, { overwrite: true }, now);
          else await exec('UPDATE x1991.users SET email = $2, name = $3, updated_at = $4 WHERE id = $1', [user.id, user.email.slice(0, 320), user.name.slice(0, 200), now]);
          // Notifications follow the person's current address.
          if (user.email) await exec('UPDATE parity.notification_subscriptions SET email = $2 WHERE user_id = $1 AND email <> $2', [user.id, user.email]);
        }
        break;
      }
      case 'user.deleted': {
        const id = str(data.id);
        if (id) {
          await forgetMember(id, null);
          await exec('DELETE FROM x1991.users WHERE id = $1', [id]);
        }
        break;
      }
      case 'organization.created':
      case 'organization.updated': {
        const id = str(data.id);
        // Never resurrects a deleted organisation: the upsert only touches live rows' display fields.
        if (id) await upsertOrganization({ id, slug: str(data.slug) || null, name: str(data.name) }, { overwrite: true }, now);
        break;
      }
      case 'organization.deleted': {
        const id = str(data.id);
        if (id) {
          await exec('UPDATE x1991.organizations SET deleted_at = $2, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL', [id, now]);
          // Product data is purged by the cron after a grace period (see retention.ts).
          await exec(
            `INSERT INTO parity.org_purges (org_id, requested_at, purge_after) VALUES ($1, $2, $3)
             ON CONFLICT (org_id) DO NOTHING`,
            [id, now, now + config.orgPurgeGraceDays * 24 * 60 * 60 * 1000],
          );
          // Tokens stop working immediately (authenticateToken ignores deleted organisations); revoke them for good measure.
          await exec(
            `UPDATE parity.project_tokens SET revoked_at = $2
              WHERE revoked_at IS NULL AND project_id IN (SELECT id FROM parity.projects WHERE org_id = $1)`,
            [id, now],
          );
        }
        break;
      }
      case 'organizationMembership.created':
      case 'organizationMembership.updated': {
        const org = (data.organization ?? {}) as Record<string, unknown>;
        const user = (data.public_user_data ?? {}) as Record<string, unknown>;
        const orgId = str(org.id);
        const userId = str(user.user_id);
        if (orgId && userId) {
          await upsertOrganization({ id: orgId, slug: str(org.slug) || null, name: str(org.name) }, { overwrite: false }, now);
          await upsertUser(
            { id: userId, email: str(user.identifier), name: [str(user.first_name), str(user.last_name)].filter(Boolean).join(' ') },
            { overwrite: false },
            now,
          );
          await upsertMembership(orgId, userId, str(data.role) || 'org:member', now);
        }
        break;
      }
      case 'organizationMembership.deleted': {
        const orgId = str((data.organization as Record<string, unknown> | undefined)?.id);
        const userId = str((data.public_user_data as Record<string, unknown> | undefined)?.user_id);
        if (orgId && userId) await forgetMember(userId, orgId);
        break;
      }
      default:
        handled = false;
    }
    return { received: true, duplicate: false, handled };
  });
}

export async function handleClerkWebhook(req: Request): Promise<{ received: true; duplicate: boolean; handled: boolean }> {
  const secret = config.clerkWebhookSecret;
  if (!secret) throw new HttpError(503, 'clerk_webhook_not_configured', 'CLERK_WEBHOOK_SIGNING_SECRET is not set on this server');
  if (Number(req.headers.get('content-length')) > 1024 * 1024) throw tooLarge();
  const deliveryId = req.headers.get('svix-id') ?? req.headers.get('webhook-id');
  let event: ClerkEvent;
  try {
    const { verifyWebhook } = await import('@clerk/nextjs/webhooks');
    event = (await verifyWebhook(req as never, { signingSecret: secret })) as unknown as ClerkEvent;
  } catch {
    throw new HttpError(400, 'invalid_signature', 'Webhook verification failed');
  }
  if (!deliveryId) throw new HttpError(400, 'invalid_request', 'Missing delivery id');
  return applyClerkEvent(event, deliveryId);
}
