import { PermanentEmailError, RetryableEmailError } from '../errors.ts';
import type { EmailMessage, EmailProvider } from '../types.ts';
import { validateMessage } from './validate.ts';

const DEFAULT_BASE_URL = 'https://api.resend.com';
const TIMEOUT_MS = 10_000;
const MAX_TAG_LENGTH = 256;

/** Resend tag names and values allow only ASCII letters, digits, "_" and "-", up to 256 chars. */
export function sanitiseTags(tags: Record<string, string> | undefined): { name: string; value: string }[] {
  if (!tags) return [];
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, MAX_TAG_LENGTH);
  const out: { name: string; value: string }[] = [];
  for (const [rawName, rawValue] of Object.entries(tags)) {
    const name = clean(rawName);
    const value = clean(rawValue);
    if (name === '' || value === '') continue;
    out.push({ name, value });
  }
  return out;
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (raw === null || raw.trim() === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(raw.trim())) return Math.ceil(Number(raw.trim()));
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

export function createResendProvider(
  env: Record<string, string | undefined>,
  deps: { fetch?: typeof fetch } = {},
): EmailProvider {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error('EMAIL_PROVIDER is "resend" but RESEND_API_KEY is not set');
  const baseUrl = (env.RESEND_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/emails`;

  /** Nothing that leaves this module may contain the key, even if an upstream error echoes it. */
  const redact = (text: string) => text.split(apiKey).join('[redacted]').slice(0, 400);

  return {
    name: 'resend',
    async send(message: EmailMessage): Promise<{ id: string }> {
      validateMessage(message, env);

      const body: Record<string, unknown> = {
        from: message.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
      };
      if (message.headers && Object.keys(message.headers).length > 0) body.headers = message.headers;
      const tags = sanitiseTags(message.tags);
      if (tags.length > 0) body.tags = tags;

      const doFetch = deps.fetch ?? globalThis.fetch;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      let response: Response;
      let raw: string;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': message.idempotencyKey,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        raw = await response.text();
      } catch (error) {
        if (controller.signal.aborted) {
          throw new RetryableEmailError(`Resend request timed out after ${TIMEOUT_MS / 1000}s`);
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new RetryableEmailError(`Resend request failed: ${redact(detail)}`);
      } finally {
        clearTimeout(timer);
      }

      let parsed: { id?: unknown; name?: unknown; message?: unknown } = {};
      try {
        const json: unknown = JSON.parse(raw);
        if (json !== null && typeof json === 'object') parsed = json as typeof parsed;
      } catch {
        // Non-JSON body (gateway error page, empty response): classified by status alone.
      }

      const status = response.status;
      if (status >= 200 && status < 300) {
        if (typeof parsed.id === 'string' && parsed.id !== '') return { id: parsed.id };
        // Accepted but unreadable. Retrying with the same idempotency key returns the original result.
        throw new RetryableEmailError(`Resend responded ${status} without an email id`);
      }

      const code = typeof parsed.name === 'string' ? parsed.name : undefined;
      const upstream = typeof parsed.message === 'string' ? parsed.message : undefined;
      const description = redact(
        `Resend responded ${status}${code ? ` (${code})` : ''}${upstream ? `: ${upstream}` : ''}`,
      );

      if (status === 429) {
        const seconds = retryAfterSeconds(response);
        throw new RetryableEmailError(description, seconds === undefined ? undefined : { retryAfterSeconds: seconds });
      }
      // 409 = idempotency conflict. A duplicate still in flight will resolve, so retry; the same
      // key reused with a DIFFERENT payload never will.
      if (status === 409) {
        if (code === 'invalid_idempotent_request') throw new PermanentEmailError(description, { status });
        throw new RetryableEmailError(description);
      }
      if (status >= 500 || status === 408) throw new RetryableEmailError(description);
      throw new PermanentEmailError(description, { status });
    },
  };
}
