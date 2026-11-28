import { created, userRoute } from '@/server/api';
import { readJson } from '@/server/http';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { MAX_RUN_REQUEST_BYTES, createManagedRun, listManagedRuns } from '@/server/managed/runs';

export const runtime = 'nodejs';
type P = { org: string };

/** Managed runs of the workspace, newest first. Any member. Gated: managed execution. */
export const GET = userRoute<P>(({ auth, params, query, page }) => listManagedRuns(auth, params.org, { project: query.get('project'), limit: page().limit }), MANAGED_ROUTE);

/**
 * Admits a managed run for two verified origins, or says why not. Members.
 * Credentials in the body are sealed to the executor before anything is stored
 * and are never returned. Gated: managed execution.
 */
export const POST = userRoute<P>(async ({ auth, params, req, ip }) => created(await createManagedRun(auth, params.org, await readJson(req, MAX_RUN_REQUEST_BYTES), ip)), MANAGED_ROUTE);
