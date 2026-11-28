import { userRoute } from '@/server/api';
import { createPortal } from '@/server/billing';
import { appOrigin } from '@/server/http';

export const runtime = 'nodejs';
type P = { org: string };

export const POST = userRoute<P>(async ({ auth, params, optionalBody, req }) =>
  createPortal(auth, params.org, await optionalBody(), appOrigin(req)),
);
