import { route } from '@/server/http';
import { handleResults } from '@/server/managed/executor';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * The executor delivers a result (or the rejection of a dispatch). Signed twice
 * by the executor; idempotent by job id and nonce. Gated: managed execution.
 */
export const POST = route((req) => handleResults(req), { csrf: false });
