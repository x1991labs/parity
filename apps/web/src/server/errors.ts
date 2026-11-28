/** Errors that map 1:1 onto the uniform API error JSON. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  readonly headers: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

export const notFound = (message = 'Not found') => new HttpError(404, 'not_found', message);
export const forbidden = (message = 'You do not have permission to do that') =>
  new HttpError(403, 'forbidden', message);
export const unauthorized = (message = 'Authentication required') =>
  new HttpError(401, 'unauthorized', message);
export const badRequest = (message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(400, 'invalid_request', message, extra);
export const conflict = (code: string, message: string) => new HttpError(409, code, message);
export const tooLarge = (message = 'Request body is too large') =>
  new HttpError(413, 'payload_too_large', message);
export const rateLimited = (retryAfterSeconds: number) =>
  new HttpError(
    429,
    'rate_limited',
    'Too many requests. Try again later.',
    { retry_after: retryAfterSeconds },
    { 'Retry-After': String(retryAfterSeconds) },
  );
export const organizationRequired = () =>
  new HttpError(409, 'organization_required', 'Select or create an organisation first');
