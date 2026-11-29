// Seeded pseudo-random numbers. Every draw the harness makes comes from a stream named by what
// it is for (the seed, the case, the dimension, the environment, the run), so that a case can
// be made again exactly from its seed and number, and so that adding a dimension to the
// generator does not move the draws of the dimensions that were already there.

/** FNV-1a over a text, 32 bits. */
export function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A stream of numbers in [0, 1) for the given labels (mulberry32 over their hash). */
export function stream(...labels) {
  let a = hash(labels.map(String).join('\u0001')) || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // The first values of a stream seeded with a small hash are correlated with it: discard some.
  next(); next();
  return next;
}

export const int = (rand, below) => Math.floor(rand() * below);
export const pick = (rand, list) => list[int(rand, list.length)];

/** One of `values`, by `weights` (same length; a missing weight counts as 1). */
export function weighted(rand, values, weights = []) {
  const total = values.reduce((sum, _, i) => sum + (weights[i] ?? 1), 0);
  let at = rand() * total;
  for (let i = 0; i < values.length; i++) {
    at -= weights[i] ?? 1;
    if (at < 0) return values[i];
  }
  return values[values.length - 1];
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const HEX = '0123456789abcdef';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const chars = (rand, alphabet, length) => Array.from({ length }, () => alphabet[int(rand, alphabet.length)]).join('');
export const base62 = (rand, length) => chars(rand, BASE62, length);
export const hex = (rand, length) => chars(rand, HEX, length);
export const letters = (rand, length) => chars(rand, 'abcdefghijklmnopqrstuvwxyz', length);

export function uuid(rand) {
  const h = hex(rand, 32).split('');
  h[12] = '4';
  h[16] = '89ab'[int(rand, 4)];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** A ULID: ten characters of time, sixteen of randomness, Crockford base 32. */
export function ulid(rand, ms) {
  let time = '';
  let t = Math.floor(ms);
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time + chars(rand, CROCKFORD, 16);
}
