import { PermanentEmailError } from '../errors.ts';
import type { EmailMessage } from '../types.ts';

const CRLF = /[\r\n]/;
const CONTROL = /[\u0000-\u001F\u007F]/;
// Deliberately conservative: one mailbox, no display name, no comments, no lists.
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
// Headers that would change routing or structure; the message fields own these.
const RESERVED_HEADERS = new Set([
  'from', 'to', 'cc', 'bcc', 'subject', 'sender', 'reply-to', 'return-path', 'date', 'message-id',
  'content-type', 'content-transfer-encoding', 'mime-version', 'dkim-signature',
]);

export const MAX_IDEMPOTENCY_KEY = 256;

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PermanentEmailError(`Email ${field} is required`);
  }
  return value;
}

function rejectLineBreaks(value: string, field: string): void {
  if (CRLF.test(value)) throw new PermanentEmailError(`Email ${field} must not contain line breaks`);
  if (CONTROL.test(value)) throw new PermanentEmailError(`Email ${field} must not contain control characters`);
}

/** Extracts the bare address from `addr` or `Display Name <addr>`. */
export function parseFromAddress(from: string): string {
  const trimmed = from.trim();
  const match = /^[^<>]*<([^<>]+)>$/.exec(trimmed);
  const address = (match ? match[1] ?? '' : trimmed).trim();
  if (address.length > 254 || !ADDRESS.test(address)) {
    throw new PermanentEmailError('Email from must be "address" or "Name <address>" with a valid address');
  }
  return address;
}

export function allowedFromDomains(env: Record<string, string | undefined>): string[] | undefined {
  const raw = env.EMAIL_ALLOWED_FROM_DOMAINS;
  if (raw === undefined || raw.trim() === '') return undefined;
  return raw.split(',').map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter((d) => d !== '');
}

/**
 * Validation shared by every provider, so the local substitute rejects exactly what production
 * would. Throws PermanentEmailError: none of these can succeed on retry.
 */
export function validateMessage(message: EmailMessage, env: Record<string, string | undefined>): void {
  if (message === null || typeof message !== 'object') throw new PermanentEmailError('Email message is required');

  const from = requireString(message.from, 'from');
  const to = requireString(message.to, 'to');
  const subject = requireString(message.subject, 'subject');
  requireString(message.html, 'html');
  requireString(message.text, 'text');
  const key = requireString(message.idempotencyKey, 'idempotencyKey');

  rejectLineBreaks(from, 'from');
  rejectLineBreaks(to, 'to');
  rejectLineBreaks(subject, 'subject');
  rejectLineBreaks(key, 'idempotencyKey');
  if (key.length > MAX_IDEMPOTENCY_KEY) {
    throw new PermanentEmailError(`Email idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY} characters`);
  }
  if (subject.length > 998) throw new PermanentEmailError('Email subject is too long');

  if (to.length > 254 || !ADDRESS.test(to)) {
    throw new PermanentEmailError('Email to must be a single plain email address');
  }

  const fromAddress = parseFromAddress(from);
  const allowed = allowedFromDomains(env);
  if (allowed) {
    const domain = fromAddress.slice(fromAddress.lastIndexOf('@') + 1).toLowerCase();
    if (!allowed.includes(domain)) {
      throw new PermanentEmailError(`Email from domain "${domain}" is not in EMAIL_ALLOWED_FROM_DOMAINS`);
    }
  }

  if (message.headers !== undefined) {
    if (message.headers === null || typeof message.headers !== 'object') {
      throw new PermanentEmailError('Email headers must be an object of strings');
    }
    for (const [name, value] of Object.entries(message.headers)) {
      if (!HEADER_NAME.test(name)) throw new PermanentEmailError('Email header names may only contain letters, digits and "-"');
      if (RESERVED_HEADERS.has(name.toLowerCase())) {
        throw new PermanentEmailError(`Email header "${name}" is reserved; use the message fields instead`);
      }
      if (typeof value !== 'string') throw new PermanentEmailError(`Email header "${name}" must be a string`);
      rejectLineBreaks(value, `header "${name}"`);
    }
  }

  if (message.tags !== undefined) {
    if (message.tags === null || typeof message.tags !== 'object') {
      throw new PermanentEmailError('Email tags must be an object of strings');
    }
    for (const [name, value] of Object.entries(message.tags)) {
      if (typeof value !== 'string') throw new PermanentEmailError(`Email tag "${name.slice(0, 40)}" must be a string`);
    }
  }
}
