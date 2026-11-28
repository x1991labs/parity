/**
 * The two halves of "may this workspace use managed execution", in the order
 * every managed route applies them:
 *
 *   1. the deployment gate (PARITY_MANAGED_EXECUTION). While it is shut every
 *      managed route answers 503 `managed_execution_disabled`, before
 *      authentication and before the database is touched, to everyone alike;
 *   2. the workspace: the caller's active organisation, their role, and the
 *      `managed_execution` entitlement (Pro and Team; never Free).
 */
import type { Role } from '../../lib/api-types.ts';
import { requireOrg, type AuthContext, type OrgAccess } from '../access.ts';
import { requireCapability } from '../entitlements.ts';
import { HttpError } from '../errors.ts';
import { managedExecutionEnabled } from '../gates.ts';

export const MANAGED_DISABLED_CODE = 'managed_execution_disabled';

/** Throws 503 while the managed execution gate is shut. */
export function assertManagedExecution(): void {
  if (!managedExecutionEnabled(process.env)) {
    throw new HttpError(503, MANAGED_DISABLED_CODE, 'Managed execution is not available on this service yet.');
  }
}

/** Options for `userRoute`: the gate is checked before the caller is even identified. */
export const MANAGED_ROUTE = { before: assertManagedExecution } as const;

/** The caller's workspace, with the role floor and the entitlement. Another workspace is a 404. */
export function requireManaged(auth: AuthContext, orgRef: string, minRole: Role = 'viewer'): OrgAccess {
  assertManagedExecution();
  const access = requireOrg(auth, orgRef, minRole);
  requireCapability(access.org, 'managed_execution');
  return access;
}
