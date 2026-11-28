/**
 * Glue for route handlers that act for a signed-in user: CSRF check,
 * authentication through the identity port, uniform JSON and errors.
 * Handlers stay thin: parse → server function → JSON.
 */
import type { UserDto } from '../lib/api-types.ts';
import { requireAuth, type AuthContext } from './access.ts';
import { clientIp, json, pageLimit, readJson, readOptionalJson, route } from './http.ts';

export interface UserContext<P> {
  req: Request;
  params: P;
  auth: AuthContext;
  user: UserDto;
  ip: string | null;
  /** Query string. */
  query: URLSearchParams;
  /** Parsed JSON body (size-limited). */
  body(): Promise<unknown>;
  /** Like body(), but an empty body is `{}`. */
  optionalBody(): Promise<unknown>;
  page(): { cursor: string | null; limit: number };
}

export interface UserRouteOptions {
  /** Runs before authentication: a feature that is switched off answers the same to everyone. */
  before?: () => void;
}

export function userRoute<P = Record<string, never>>(handler: (ctx: UserContext<P>) => Promise<unknown> | unknown, options: UserRouteOptions = {}) {
  return route<P>(async (req, params) => {
    options.before?.();
    const auth = await requireAuth(req);
    const query = new URL(req.url).searchParams;
    return handler({
      req,
      params,
      auth,
      user: auth.user,
      ip: clientIp(req),
      query,
      body: () => readJson(req),
      optionalBody: () => readOptionalJson(req),
      page: () => ({ cursor: query.get('cursor'), limit: pageLimit(query.get('limit')) }),
    });
  });
}

export const created = (data: unknown): Response => json(data, 201);
