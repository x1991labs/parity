/**
 * Blob store port. BLOB_STORE=r2|postgres (default: r2 when R2_BUCKET and
 * R2_ACCESS_KEY_ID are set, otherwise postgres).
 */
import { config } from '../../env.ts';
import { createPostgresBlobStore } from './postgres.ts';
import { createR2BlobStore } from './r2.ts';
import type { BlobStore } from './types.ts';

export { BlobStoreError, type BlobStore } from './types.ts';

let override: BlobStore | null = null;
let cached: { key: string; store: BlobStore } | null = null;

/** Test hook. */
export function setBlobStoreForTests(store: BlobStore | null): void {
  override = store;
}

export function getBlobStore(): BlobStore {
  if (override) return override;
  const kind = config.blobStore;
  const r2 = config.r2;
  const key = [kind, r2.accountId, r2.accessKeyId, r2.bucket, r2.endpoint, r2.region].join('|');
  if (cached?.key === key) return cached.store;
  let store: BlobStore;
  if (kind === 'r2') {
    if (!r2.accessKeyId || !r2.secretAccessKey || !r2.bucket) {
      throw new Error('BLOB_STORE=r2 requires R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET');
    }
    store = createR2BlobStore({
      accountId: r2.accountId,
      accessKeyId: r2.accessKeyId,
      secretAccessKey: r2.secretAccessKey,
      bucket: r2.bucket,
      endpoint: r2.endpoint,
      region: r2.region,
    });
  } else {
    store = createPostgresBlobStore();
  }
  cached = { key, store };
  return store;
}
