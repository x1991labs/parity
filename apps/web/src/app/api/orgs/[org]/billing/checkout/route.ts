import { userRoute } from '@/server/api';
import { createCheckout } from '@/server/billing';
import { appOrigin } from '@/server/http';

export const runtime = 'nodejs';
type P = { org: string };

export const POST = userRoute<P>(async ({ auth, params, body, req, ip }) =>
  createCheckout(auth, params.org, await body(), appOrigin(req), ip),
);
