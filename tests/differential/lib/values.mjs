// The forms values take: identifiers and times. Used by the server to make them, by the fault
// planter to alter them, and by the oracles to recognise them.
import { base62, hex, int, letters, ulid, uuid } from './rng.mjs';

export const ADJECTIVES = ['amber', 'brisk', 'calm', 'dusty', 'eager', 'faint', 'giant', 'hasty', 'ivory', 'jolly', 'keen', 'lunar', 'mossy', 'noble', 'olive', 'proud'];
export const NOUNS = ['falcon', 'garnet', 'harbor', 'island', 'jungle', 'kettle', 'lantern', 'meadow', 'nectar', 'orchard', 'pebble', 'quartz', 'river', 'summit', 'thicket', 'valley'];

export const wordsOf = (n) => [ADJECTIVES[n % ADJECTIVES.length], NOUNS[(n * 7 + 3) % NOUNS.length]];
export const slugify = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item';

/**
 * A new identifier of `resource`'s form. `rand` is the stream it is drawn from, `n` the ordinal
 * of the row (which is what a counter would be at), `hint` a text a slug or an address is made
 * from. Numbers come back as numbers, everything else as text.
 */
export function makeIdentifier(resource, rand, n, hint, offset = 0) {
  switch (resource.idForm) {
    case 'int-small': return 1 + n + offset;
    case 'int-large': return 1_000_000_000_000 + int(rand, 8_000_000) * 1_000_003 + int(rand, 1_000_000);
    case 'uuid': return uuid(rand);
    case 'ulid': return ulid(rand, Date.UTC(2026, 4, 1) + n * 61_000 + int(rand, 1000));
    case 'prefixed': return `${resource.prefix}_${base62(rand, resource.idLength)}`;
    case 'hex-short': return hex(rand, resource.idLength);
    case 'slug': return `${slugify(hint)}-${letters(rand, 3)}`;
    case 'email': return `${slugify(hint).replace(/-/g, '.')}.${letters(rand, 2)}@example.test`;
    default: throw new Error(`no identifier form ${resource.idForm}`);
  }
}

/** The JSON Schema of an identifier of this form. */
export function identifierSchema(form) {
  if (form === 'int-small' || form === 'int-large') return { type: 'integer' };
  if (form === 'uuid') return { type: 'string', format: 'uuid' };
  if (form === 'email') return { type: 'string', format: 'email' };
  return { type: 'string' };
}

const two = (n) => String(n).padStart(2, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An instant (milliseconds) in one of the forms the engine reads. */
export function renderTime(ms, form) {
  const d = new Date(ms);
  const seconds = Math.floor(ms / 1000);
  switch (form) {
    case 'rfc3339-s': return `${d.toISOString().slice(0, 19)}Z`;
    case 'rfc3339-ms': return d.toISOString();
    case 'sql': return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
    case 'rfc2822': return `${DAYS[d.getUTCDay()]}, ${two(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
    case 'epoch-s': return seconds;
    case 'epoch-ms': return Math.floor(ms);
    case 'epoch-s-string': return String(seconds);
    case 'epoch-ms-string': return String(Math.floor(ms));
    default: throw new Error(`no time form ${form}`);
  }
}

/** The instant a rendered time stands for, or null when the value is not in that form. */
export function parseTime(value, form) {
  switch (form) {
    case 'rfc3339-s': case 'rfc3339-ms': { const t = Date.parse(value); return Number.isNaN(t) ? null : t; }
    case 'sql': { const t = Date.parse(`${String(value).replace(' ', 'T')}Z`); return Number.isNaN(t) ? null : t; }
    case 'rfc2822': { const t = Date.parse(value); return Number.isNaN(t) ? null : t; }
    case 'epoch-s': case 'epoch-s-string': { const n = Number(value); return Number.isFinite(n) ? n * 1000 : null; }
    case 'epoch-ms': case 'epoch-ms-string': { const n = Number(value); return Number.isFinite(n) ? n : null; }
    default: return null;
  }
}

/** The JSON Schema of a time in this form. */
export function timeSchema(form) {
  if (form === 'rfc3339-s' || form === 'rfc3339-ms') return { type: 'string', format: 'date-time' };
  if (form === 'epoch-s' || form === 'epoch-ms') return { type: 'integer' };
  return { type: 'string' };
}
