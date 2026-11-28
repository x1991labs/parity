/**
 * Blob store port. Where run artifacts (encrypted scenario payloads) live:
 *
 *   r2-binding  the Worker's R2 bucket binding (`PARITY_ARTIFACTS`). Production
 *               on Cloudflare: no access keys, no S3 endpoint.
 *   r2          the S3-compatible API with R2_* credentials — R2 from a host
 *               that is not a Worker, or any S3-compatible store.
 *   postgres    table `parity.blobs`. Local development and tests only.
 *
 * Selection (`selectBlobStore`):
 *   BLOB_STORE=r2        binding if present, else S3 credentials, else an error.
 *   BLOB_STORE=postgres  Postgres, explicitly.
 *   unset                binding → S3 credentials → Postgres. In production the
 *                        last step is refused: artifacts must not land in
 *                        PostgreSQL by accident.
 *
 * There is no fallback between stores at run time: when the selected store
 * fails, the request fails (503) and nothing is written anywhere else.
 */
import { config } from '../../env.ts';
import { getBindings, type R2BucketBinding } from '../cloudflare/index.ts';
import { createPostgresBlobStore } from './postgres.ts';
import { createR2BlobStore } from './r2.ts';
import { createR2BindingBlobStore } from './r2-binding.ts';
import type { BlobStore } from './types.ts';

export { BlobStoreError, type BlobStore } from './types.ts';

export type BlobStoreKind = BlobStore['name'];

export interface BlobSelectionInput {
  /** BLOB_STORE, when set. */
  choice: 'r2' | 'postgres' | null;
  /** The R2 bucket binding is present (Workers only). */
  hasBinding: boolean;
  /** R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY are all set. */
  hasS3Credentials: boolean;
  /** Production rules apply. */
  strict: boolean;
}

/** Pure selection logic (unit-tested). */
export function selectBlobStore(input: BlobSelectionInput): 'r2-binding' | 'r2' | 'postgres' {
  if (input.choice === 'postgres') return 'postgres';
  if (input.hasBinding) return 'r2-binding';
  if (input.hasS3Credentials) return 'r2';
  if (input.choice === 'r2') {
    throw new Error(
      'BLOB_STORE=r2 requires the PARITY_ARTIFACTS bucket binding (Workers) or R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET',
    );
  }
  if (input.strict) {
    throw new Error(
      'No artifact store configured: bind the PARITY_ARTIFACTS R2 bucket or set R2_* credentials. Storing artifacts in PostgreSQL in production requires an explicit BLOB_STORE=postgres',
    );
  }
  return 'postgres';
}

let override: BlobStore | null = null;
let cached: { key: string; store: BlobStore } | null = null;
// One wrapper per bucket binding object; never holds anything request-scoped itself.
const bindingStores = new WeakMap<R2BucketBinding, BlobStore>();

/** Test hook. */
export function setBlobStoreForTests(store: BlobStore | null): void {
  override = store;
}

export function getBlobStore(): BlobStore {
  if (override) return override;
  const r2 = config.r2;
  const bucket = getBindings()?.PARITY_ARTIFACTS ?? null;
  const kind = selectBlobStore({
    choice: config.blobStoreChoice,
    hasBinding: bucket !== null,
    hasS3Credentials: Boolean(r2.bucket && r2.accessKeyId && r2.secretAccessKey),
    strict: config.isStrictProduction,
  });
  if (kind === 'r2-binding') {
    let store = bindingStores.get(bucket!);
    if (!store) {
      store = createR2BindingBlobStore(bucket!);
      bindingStores.set(bucket!, store);
    }
    return store;
  }
  const key = [kind, r2.accountId, r2.accessKeyId, r2.bucket, r2.endpoint, r2.region].join('|');
  if (cached?.key === key) return cached.store;
  const store =
    kind === 'r2'
      ? createR2BlobStore({
          accountId: r2.accountId,
          accessKeyId: r2.accessKeyId!,
          secretAccessKey: r2.secretAccessKey!,
          bucket: r2.bucket!,
          endpoint: r2.endpoint,
          region: r2.region,
        })
      : createPostgresBlobStore();
  cached = { key, store };
  return store;
}

/** Which store is active, for health output and the seed script. Never throws. */
export function blobStoreKind(): BlobStoreKind | 'unconfigured' {
  try {
    return getBlobStore().name;
  } catch {
    return 'unconfigured';
  }
}
