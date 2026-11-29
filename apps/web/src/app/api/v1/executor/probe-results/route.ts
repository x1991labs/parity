import { route } from '@/server/http';
import { handleProbeResults } from '@/server/managed/executor';

export const runtime = 'nodejs';
export const maxDuration = 30;

/**
 * The executor delivers the result of a verification probe. Signed twice by
 * the executor (the request, and the result envelope under its own context);
 * idempotent by probe id and nonce. Gated: managed execution.
 */
export const POST = route((req) => handleProbeResults(req), { csrf: false });
