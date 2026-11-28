/**
 * HTTP plumbing shared by all route handlers. Uses only web-standard
 * Request/Response so it can be exercised without Next.
 */
import { z } from 'zod';
import { withRequestScope } from './db.ts';
import { config } from './env.ts';
import { HttpError, badRequest, tooLarge } from './errors.ts';

const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function json(data: unknown, status = 200, headers: Record<string, string> | Headers = {}): Response {
  const h = new Headers(BASE_HEADERS);
  new Headers(headers).forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') h.append(key, value);
    else h.set(key, value);
  });
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return json({ error: { code: err.code, message: err.message, ...err.extra } }, err.status, err.headers);
  }
  if ((err as { code?: unknown } | null)?.code === '23505') {
    // A unique constraint decided a race that the handler did not map itself.
    return json({ error: { code: 'conflict', message: 'That already exists' } }, 409);
  }
  // Never echo internals to the client; log the error itself (no request data).
  console.error('[parity] unhandled error:', describeError(err));
  return json({ error: { code: 'internal', message: 'Internal server error' } }, 500);
}

/**
 * What gets logged for an unexpected error. Database errors can quote
 * offending values in their message, so for those only the SQLSTATE and the
 * stack frames are kept.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown';
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    const frames = (err.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 8);
    return [`database error ${code}`, ...frames].join('\n');
  }
  return err.stack ?? err.message;
}

/** Reads the body while enforcing `maxBytes` on the stream itself. */
export async function readBody(req: Request, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Reads a body as UTF-8 text while enforcing `maxBytes` on the stream itself.
 * Decodes chunk by chunk, so the bytes and the decoded text of a large body
 * are never both held in full (unlike `readBody(...).toString()`).
 */
export async function readBodyText(req: Request, maxBytes: number): Promise<{ text: string; bytes: number }> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!req.body) return { text: '', bytes: 0 };
  const reader = req.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parts: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return { text: parts.length === 1 ? parts[0]! : parts.join(''), bytes: total };
}

export function parseJsonText(text: string): unknown {
  if (text.length === 0) throw badRequest('Request body must be JSON');
  try {
    return JSON.parse(text);
  } catch {
    // Deliberately no detail: parser messages can quote the payload.
    throw badRequest('Request body is not valid JSON');
  }
}

export function parseJsonBuffer(buf: Buffer): unknown {
  if (buf.length === 0) throw badRequest('Request body must be JSON');
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    // Deliberately no detail: parser messages can quote the payload.
    throw badRequest('Request body is not valid JSON');
  }
}

export async function readJson(req: Request, maxBytes = config.limits.jsonBodyBytes): Promise<unknown> {
  return parseJsonBuffer(await readBody(req, maxBytes));
}

/** Like readJson, but an empty body is treated as `{}`. */
export async function readOptionalJson(req: Request): Promise<unknown> {
  const buf = await readBody(req, config.limits.jsonBodyBytes);
  return buf.length === 0 ? {} : parseJsonBuffer(buf);
}

export function parse<T>(schema: z.ZodType<T>, value: unknown, what = 'Invalid request'): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.map(String).join('.'),
    // Messages describe the expectation; they never include the offending value.
    message: issue.message.slice(0, 200),
  }));
  const first = issues[0];
  throw badRequest(first ? `${what}: ${first.path ? `${first.path}: ` : ''}${first.message}` : what, { issues });
}

/**
 * Best-effort client address. Behind N trusted proxies the Nth entry from the
 * right of X-Forwarded-For is the first address not written by the client.
 */
export function clientIp(req: Request): string | null {
  const hops = config.trustedProxyHops;
  if (hops <= 0) return null;
  const parts = (req.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const ip = parts[parts.length - hops] ?? parts[0];
  return ip ? ip.slice(0, 64) : null;
}

/**
 * CSRF defence for cookie-authenticated endpoints: state-changing requests
 * must come from our own origin.
 */
export function assertSameOrigin(req: Request): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  const fail = () => new HttpError(403, 'csrf_failed', 'Cross-site request rejected');
  const origin = req.headers.get('origin');
  if (origin === null) {
    if (req.headers.get('sec-fetch-site') === 'same-origin') return;
    throw fail();
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw fail();
  }
  const appUrl = config.appUrl;
  if (appUrl) {
    if (parsed.origin === appUrl) return;
    throw fail();
  }
  const host = req.headers.get('host') ?? safeHost(req.url);
  if (host && parsed.host.toLowerCase() === host.toLowerCase()) return;
  throw fail();
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** `Authorization: Bearer <value>`. */
export function bearer(req: Request): string | null {
  const header = req.headers.get('authorization');
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  return match?.[1] ?? null;
}

/** Origin used to build absolute links (run URLs, Stripe return URLs). */
export function appOrigin(req: Request): string {
  if (config.appUrl) return config.appUrl;
  const url = new URL(req.url);
  const host = req.headers.get('host');
  return host ? `${url.protocol}//${host}` : url.origin;
}

export interface RouteOptions {
  /** Default true. Disable only for endpoints that never use cookie auth. */
  csrf?: boolean;
}

type Handler<P> = (req: Request, params: P) => Promise<unknown> | unknown;

/** Dynamic path segments are identifiers or slugs; anything else cannot exist. */
function checkParams(params: unknown): void {
  for (const value of Object.values((params ?? {}) as Record<string, unknown>)) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.includes('\u0000')) {
      throw new HttpError(404, 'not_found', 'Not found');
    }
  }
}

/**
 * Wraps a handler into a Next-compatible route function: applies the CSRF
 * check, serialises the result, and maps errors to the uniform error JSON.
 */
export function route<P = Record<string, never>>(handler: Handler<P>, options: RouteOptions = {}) {
  return (req: Request, context: { params: Promise<P> }): Promise<Response> =>
    // One database scope per request (a per-request connection on Workers).
    withRequestScope(async () => {
      try {
        if (options.csrf !== false) assertSameOrigin(req);
        const params = await context.params;
        checkParams(params);
        const result = await handler(req, params);
        if (result instanceof Response) {
          if (!result.headers.has('Cache-Control')) result.headers.set('Cache-Control', 'no-store');
          return result;
        }
        return json(result ?? { ok: true });
      } catch (err) {
        return errorResponse(err);
      }
    });
}

// ---- cursors & misc --------------------------------------------------------

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor<T>(schema: z.ZodType<T>, cursor: string | null): T | null {
  if (!cursor) return null;
  try {
    const result = schema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (result.success) return result.data;
  } catch {
    /* fall through */
  }
  throw badRequest('Invalid cursor');
}

export function pageLimit(raw: string | null, fallback = 50, max = 200): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw badRequest('Invalid limit');
  return Math.min(n, max);
}

export const iso = (ms: number): string => new Date(ms).toISOString();
export const isoOrNull = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined ? null : new Date(ms).toISOString();
