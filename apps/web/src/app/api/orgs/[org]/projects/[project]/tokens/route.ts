import { created, userRoute } from '@/server/api';
import { createToken, listTokens } from '@/server/tokens';

export const runtime = 'nodejs';
type P = { org: string; project: string };

export const GET = userRoute<P>(({ auth, params }) => listTokens(auth, params.org, params.project));
/** The plaintext token is in this response and nowhere else, ever. */
export const POST = userRoute<P>(async ({ auth, params, body, ip }) =>
  created(await createToken(auth, params.org, params.project, await body(), ip)),
);
