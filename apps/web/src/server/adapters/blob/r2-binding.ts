/**
 * Cloudflare R2 through a Worker bucket binding (`PARITY_ARTIFACTS`).
 *
 * The production path on Workers: no access keys exist anywhere, nothing is
 * signed, and bytes go straight from the isolate to R2 without a round trip
 * through the public S3 endpoint.
 */
import type { R2BucketBinding } from '../cloudflare/index.ts';
import { BlobStoreError, type BlobStore } from './types.ts';

/** R2 deletes at most 1000 keys per call. */
const DELETE_BATCH = 1000;

export function createR2BindingBlobStore(bucket: R2BucketBinding): BlobStore {
  // Binding errors can name the bucket or key; callers only ever see the operation.
  const fail = (operation: string) => new BlobStoreError(`Blob store unavailable (${operation})`);
  return {
    name: 'r2-binding',
    async put(key, data) {
      try {
        await bucket.put(key, data);
      } catch {
        throw fail('PUT');
      }
    },
    async get(key) {
      try {
        const object = await bucket.get(key);
        return object ? new Uint8Array(await object.arrayBuffer()) : null;
      } catch {
        throw fail('GET');
      }
    },
    async delete(keys) {
      try {
        for (let i = 0; i < keys.length; i += DELETE_BATCH) await bucket.delete(keys.slice(i, i + DELETE_BATCH));
      } catch {
        throw fail('DELETE');
      }
    },
  };
}
