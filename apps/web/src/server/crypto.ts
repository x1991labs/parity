/**
 * Hashing, HMAC and payload encryption at rest. Uses node:crypto for hashing
 * (available on Workers with nodejs_compat) and WebCrypto for AES-256-GCM.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { config } from './env.ts';

// ---- hashing ---------------------------------------------------------------

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hmacHex(key: string | Uint8Array, input: string): string {
  return createHmac('sha256', key).update(input).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Constant-time string comparison (length is not hidden). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

// ---- data keys -------------------------------------------------------------

export interface DataKey {
  id: string;
  key: Buffer;
}

const DEV_KEY_ID = 'dev';
let cache: { source: string; current: DataKey; all: Map<string, Buffer> } | null = null;
let warned = false;

function decodeKey(raw: string, name: string): Buffer {
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error(`${name} must be 32 bytes, base64 encoded (e.g. \`openssl rand -base64 32\`)`);
  return key;
}

function loadKeys(): NonNullable<typeof cache> {
  const raw = process.env.PARITY_DATA_KEY ?? '';
  const id = process.env.PARITY_DATA_KEY_ID?.trim() || 'k1';
  const previous = process.env.PARITY_DATA_KEYS_PREVIOUS ?? '';
  const source = `${config.isProduction ? 'p' : 'd'}|${id}|${raw}|${previous}`;
  if (cache && cache.source === source) return cache;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error('PARITY_DATA_KEY_ID must be 1-32 characters of [A-Za-z0-9_-]');
  const all = new Map<string, Buffer>();
  // Old keys stay readable after a rotation: PARITY_DATA_KEYS_PREVIOUS="k1:<base64>,k0:<base64>"
  for (const entry of previous.split(',').map((s) => s.trim()).filter(Boolean)) {
    const colon = entry.indexOf(':');
    if (colon < 1) throw new Error('PARITY_DATA_KEYS_PREVIOUS must be a comma-separated list of <id>:<base64 key>');
    all.set(entry.slice(0, colon), decodeKey(entry.slice(colon + 1), 'A key in PARITY_DATA_KEYS_PREVIOUS'));
  }
  let current: DataKey;
  if (raw) {
    current = { id, key: decodeKey(raw, 'PARITY_DATA_KEY') };
  } else if (config.isProduction) {
    throw new Error('PARITY_DATA_KEY is required in production; refusing to start without an encryption key');
  } else {
    current = { id: DEV_KEY_ID, key: createHash('sha256').update('parity-development-data-key-not-for-production').digest() };
    if (!warned) {
      warned = true;
      console.warn('[parity] PARITY_DATA_KEY is not set; using an insecure development key for encryption at rest.');
    }
  }
  all.set(current.id, current.key);
  cache = { source, current, all };
  return cache;
}

/** The key new data is encrypted with. Throws in production when unset. */
export function dataKey(): DataKey {
  return loadKeys().current;
}

/** Secret for signing things that are not data (dev sessions, unsubscribe links), derived from the data key. */
export function derivedSecret(purpose: string): Buffer {
  return createHmac('sha256', dataKey().key).update(`parity:${purpose}`).digest();
}

/**
 * The same derivation under every data key this deployment still holds, the
 * current one first. For verifying something signed before a key rotation;
 * sign with `derivedSecret`.
 */
export function derivedSecrets(purpose: string): Buffer[] {
  const { current, all } = loadKeys();
  const keys = [current.key, ...[...all.entries()].filter(([id]) => id !== current.id).map(([, key]) => key)];
  return keys.map((key) => createHmac('sha256', key).update(`parity:${purpose}`).digest());
}

// ---- encryption at rest (gzip, then AES-256-GCM) ----------------------------

const encoder = new TextEncoder();
/** Largest plaintext one encrypted chunk may expand to (decompression-bomb guard; see env limits). */
export const MAX_CHUNK_PLAINTEXT_BYTES = 32 * 1024 * 1024;
const MAGIC = 0x50; // 'P'
const VERSION = 2;
const subtleKeys = new WeakMap<Buffer, Promise<CryptoKey>>();

function subtleKey(key: Buffer): Promise<CryptoKey> {
  let imported = subtleKeys.get(key);
  if (!imported) {
    imported = crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
    subtleKeys.set(key, imported);
  }
  return imported;
}

/**
 * Layout: magic(1) | version(1) | keyIdLength(1) | keyId | iv(12) | ciphertext+tag.
 * `aad` binds the blob to where it is stored (its blob key), so a ciphertext
 * copied to another key does not decrypt.
 */
export function encryptJson(value: unknown, aad: string): Promise<{ bytes: Uint8Array; keyId: string }> {
  return encryptText(JSON.stringify(value), aad);
}

/** Like `encryptJson`, for JSON that is already serialised (ingestion serialises each scenario exactly once). */
export async function encryptText(json: string, aad: string): Promise<{ bytes: Uint8Array; keyId: string }> {
  const { id, key } = dataKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // node:zlib is native on Workers (nodejs_compat). Measured in workerd against CompressionStream: same output,
  // same time within noise (51 vs 54 ms for 10 MB), so the synchronous call stays; see apps/web/CLOUDFLARE.md.
  const plain = gzipSync(encoder.encode(json));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: 128 },
    await subtleKey(key),
    plain,
  );
  const idBytes = encoder.encode(id);
  // One allocation for the whole blob: header | key id | iv | ciphertext+tag.
  const bytes = new Uint8Array(3 + idBytes.length + iv.length + sealed.byteLength);
  bytes.set([MAGIC, VERSION, idBytes.length], 0);
  bytes.set(idBytes, 3);
  bytes.set(iv, 3 + idBytes.length);
  bytes.set(new Uint8Array(sealed), 3 + idBytes.length + iv.length);
  return { bytes, keyId: id };
}

export async function decryptJson<T>(blob: Uint8Array, aad: string): Promise<T> {
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (buf.length < 3 + 12 + 16 || buf[0] !== MAGIC || buf[1] !== VERSION) throw new Error('Unsupported encrypted payload');
  const idLength = buf[2]!;
  const id = buf.subarray(3, 3 + idLength).toString();
  const key = loadKeys().all.get(id);
  if (!key) throw new Error(`No data key with id "${id.slice(0, 32)}" is configured (see PARITY_DATA_KEYS_PREVIOUS)`);
  const iv = buf.subarray(3 + idLength, 15 + idLength);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: new TextEncoder().encode(aad), tagLength: 128 },
    await subtleKey(key),
    new Uint8Array(buf.subarray(15 + idLength)),
  );
  // Bounded: a chunk is at most the chunk target plus one scenario (a few MiB with the maximum
  // settings). workerd refuses any maxOutputLength above 128 MiB outright, so this must stay below it.
  return JSON.parse(gunzipSync(new Uint8Array(plain), { maxOutputLength: MAX_CHUNK_PLAINTEXT_BYTES }).toString('utf8')) as T;
}
