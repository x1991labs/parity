import { PermanentEmailError } from './errors.ts';

/**
 * Every dynamic string in an email is untrusted: scenario names and diff messages originate
 * from customer APIs, project names from user input. React escapes HTML; these helpers handle
 * what escaping does not (control characters, bidi overrides, unbounded length, auto-linking).
 */

// C0 + DEL + C1 controls and the Unicode line/paragraph separators → a space.
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;
// Bidi embedding/override/isolate marks and BOM: can visually reorder or hide text.
const INVISIBLE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export const MAX_TEXT = 200;

/** Single-line, control-free, length-capped text. Non-strings become ''. */
export function cleanText(value: unknown, max: number = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  const flat = value.replace(CONTROL, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  const points = Array.from(flat);
  if (points.length <= max) return flat;
  return `${points.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`;
}

/**
 * Stops mail clients from auto-linking untrusted text ("evil.example/login", "a@b.c") by
 * putting a zero-width space after the characters URL/address detectors key on. Invisible,
 * and it doubles as a wrap opportunity for long paths on narrow screens. HTML body only —
 * never use it for subjects or the plain-text part.
 */
export function unlinkable(value: string): string {
  return value.replace(/([.@:/])(?=\S)/g, '$1\u200B');
}

/** Returns the normalised URL, or throws PermanentEmailError unless it is absolute http(s). */
export function httpUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PermanentEmailError(`${field} is required and must be an http(s) URL`);
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new PermanentEmailError(`${field} is not a valid absolute URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new PermanentEmailError(`${field} must use http or https (got "${cleanText(url.protocol, 20)}")`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new PermanentEmailError(`${field} must not contain credentials`);
  }
  return url.href;
}

/** Non-negative integer count, or throws PermanentEmailError. */
export function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PermanentEmailError(`${field} must be a non-negative integer`);
  }
  return value;
}

/** Git SHAs are shortened to 7 characters; anything else (tags, branch names) is kept, cleaned. */
export function shortRevision(value: unknown): string | undefined {
  const cleaned = cleanText(value, 64);
  if (cleaned === '') return undefined;
  return /^[0-9a-f]{8,64}$/i.test(cleaned) ? cleaned.slice(0, 7).toLowerCase() : cleaned;
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-GB');
}

export function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}
