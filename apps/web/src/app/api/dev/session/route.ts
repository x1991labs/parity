import { readJson, route } from '@/server/http';
import { clearDevSession, createDevSession } from '@/server/me';

export const runtime = 'nodejs';

/** Local identity mode only (404 with Clerk): sign in as a fake user / organisation / role. */
export const POST = route(async (req) => createDevSession(req, await readJson(req)));
export const DELETE = route((req) => clearDevSession(req));
