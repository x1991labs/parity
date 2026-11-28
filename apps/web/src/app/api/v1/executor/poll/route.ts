import { route } from '@/server/http';
import { handlePoll } from '@/server/managed/executor';

export const runtime = 'nodejs';
/** A poll is held open for up to PARITY_MANAGED_POLL_MAX_HOLD_S (25 s by default). */
export const maxDuration = 60;

/**
 * The executor asks for work. Authenticated by the executor's Ed25519
 * signature over `POST /v1/executor/poll` and the body; no cookie, no session,
 * so there is no CSRF surface. Gated: managed execution.
 */
export const POST = route((req) => handlePoll(req), { csrf: false });
