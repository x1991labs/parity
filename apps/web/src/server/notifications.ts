/**
 * Run notifications: a person subscribes THEMSELVES to `run_failed` email for
 * a project (Team plan). Nobody can subscribe someone else.
 */
import type { NotificationSubscriptionResponse } from '../lib/api-types.ts';
import { requireProject, type AuthContext } from './access.ts';
import { exec, maybeOne } from './db.ts';
import { can, requireCapability } from './entitlements.ts';
import { badRequest } from './errors.ts';
import { newId } from './ids.ts';
import { verifyUnsubscribeToken } from './outbox.ts';

const EVENT = 'run_failed';

async function state(projectId: string, auth: AuthContext, available: boolean): Promise<NotificationSubscriptionResponse> {
  const row = await maybeOne<{ email: string }>(
    'SELECT email FROM parity.notification_subscriptions WHERE project_id = $1 AND user_id = $2 AND event = $3',
    [projectId, auth.user.id, EVENT],
  );
  return { event: EVENT, subscribed: Boolean(row), email: row?.email ?? auth.user.email, available };
}

export async function getNotificationSubscription(auth: AuthContext, orgRef: string, projectRef: string): Promise<NotificationSubscriptionResponse> {
  const { project, org } = await requireProject(auth, orgRef, projectRef);
  return state(project.id, auth, can(org, 'run_notifications'));
}

export async function subscribeToRunFailed(auth: AuthContext, orgRef: string, projectRef: string): Promise<NotificationSubscriptionResponse> {
  const { project, org } = await requireProject(auth, orgRef, projectRef);
  requireCapability(org, 'run_notifications');
  if (!auth.user.email) throw badRequest('Your account has no email address to notify');
  await exec(
    `INSERT INTO parity.notification_subscriptions (id, project_id, user_id, email, event, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, user_id, event) DO UPDATE SET email = EXCLUDED.email`,
    [newId('sub'), project.id, auth.user.id, auth.user.email, EVENT, Date.now()],
  );
  return state(project.id, auth, true);
}

/** Always allowed, whatever the plan. */
export async function unsubscribeFromRunFailed(auth: AuthContext, orgRef: string, projectRef: string): Promise<NotificationSubscriptionResponse> {
  const { project, org } = await requireProject(auth, orgRef, projectRef);
  await exec('DELETE FROM parity.notification_subscriptions WHERE project_id = $1 AND user_id = $2 AND event = $3', [
    project.id,
    auth.user.id,
    EVENT,
  ]);
  return state(project.id, auth, can(org, 'run_notifications'));
}

/** One-click unsubscribe from an email link: authenticated by the signed token, not by a session. */
export async function unsubscribeByToken(subscriptionId: string, token: string): Promise<boolean> {
  if (!subscriptionId || !token || subscriptionId.length > 64 || token.length > 128) return false;
  if (!verifyUnsubscribeToken(subscriptionId, token)) return false;
  await exec('DELETE FROM parity.notification_subscriptions WHERE id = $1', [subscriptionId]);
  return true;
}
