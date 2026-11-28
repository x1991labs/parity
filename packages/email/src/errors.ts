/**
 * Error taxonomy shared by rendering and providers.
 *
 * The delivery queue (owned by the web backend) decides what to do from the class alone:
 *   - RetryableEmailError  → retry later with the SAME idempotency key
 *   - PermanentEmailError  → do not retry; the message (or its input) is wrong
 */

export class RetryableEmailError extends Error {
  /** Seconds the provider asked us to wait (from `Retry-After`), when it said so. */
  retryAfterSeconds?: number;

  constructor(message: string, options?: { retryAfterSeconds?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'RetryableEmailError';
    if (options?.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export class PermanentEmailError extends Error {
  /** HTTP status from the provider, when the failure came from a response. */
  status?: number;

  constructor(message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PermanentEmailError';
    if (options?.status !== undefined) this.status = options.status;
  }
}

export type WebhookVerificationReason =
  | 'invalid_secret'
  | 'missing_headers'
  | 'stale_timestamp'
  | 'invalid_signature'
  | 'invalid_payload'
  | 'unsupported_event';

/**
 * Thrown by `verifyResendWebhook`. Respond 400/401 for every reason except
 * `unsupported_event`, which means the signature was VALID but the event carries no
 * `data.email_id` (e.g. `contact.created`) — acknowledge those with 2xx so Resend stops retrying.
 */
export class WebhookVerificationError extends Error {
  readonly reason: WebhookVerificationReason;

  constructor(reason: WebhookVerificationReason, message: string) {
    super(message);
    this.name = 'WebhookVerificationError';
    this.reason = reason;
  }
}
