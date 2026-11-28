/** Local substitute: objects in the `parity.blobs` table (bytea). No credentials needed. */
import { exec, maybeOne, outsideTx } from '../../db.ts';
import type { BlobStore } from './types.ts';

export function createPostgresBlobStore(): BlobStore {
  return {
    name: 'postgres',
    // Like a remote store, never part of the caller's transaction.
    put: (key, data) =>
      outsideTx(async () => {
        await exec(
          `INSERT INTO parity.blobs (key, data, size, created_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, size = EXCLUDED.size, created_at = EXCLUDED.created_at`,
          [key, data, data.byteLength, Date.now()],
        );
      }),
    get: (key) =>
      outsideTx(async () => {
        const row = await maybeOne<{ data: Uint8Array }>('SELECT data FROM parity.blobs WHERE key = $1', [key]);
        return row ? new Uint8Array(row.data) : null;
      }),
    delete: (keys) =>
      outsideTx(async () => {
        for (let i = 0; i < keys.length; i += 500) {
          const slice = keys.slice(i, i + 500);
          await exec(`DELETE FROM parity.blobs WHERE key IN (${slice.map((_, n) => `$${n + 1}`).join(', ')})`, slice);
        }
      }),
  };
}
