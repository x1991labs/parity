/**
 * Cloudflare R2 through its S3-compatible API, signed with SigV4 by
 * `aws4fetch` (works on Workers and Node, no AWS SDK). With R2_ENDPOINT set,
 * any S3-compatible store works (MinIO, AWS S3, Backblaze, …).
 */
import { AwsClient } from 'aws4fetch';
import { BlobStoreError, type BlobStore } from './types.ts';

export interface R2Options {
  accountId?: string | null;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Overrides https://<accountId>.r2.cloudflarestorage.com */
  endpoint?: string | null;
  region?: string;
  fetch?: typeof fetch;
}

export function createR2BlobStore(options: R2Options): BlobStore {
  const endpoint = (options.endpoint ?? (options.accountId ? `https://${options.accountId}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '');
  if (!endpoint) throw new Error('R2 blob store needs R2_ACCOUNT_ID or R2_ENDPOINT');
  if (!/^https?:\/\//.test(endpoint)) throw new Error('R2_ENDPOINT must be an http(s) URL');
  const doFetch = options.fetch ?? fetch;
  const client = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    service: 's3',
    region: options.region ?? 'auto',
    retries: 0,
  });
  // Path-style addressing: <endpoint>/<bucket>/<key>, each key segment percent-encoded.
  const url = (key: string): string =>
    `${endpoint}/${encodeURIComponent(options.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;

  async function send(method: string, key: string, body?: Uint8Array): Promise<Response> {
    let res: Response;
    try {
      const signed = await client.sign(url(key), {
        method,
        body: body as BodyInit | undefined,
        headers: body ? { 'content-type': 'application/octet-stream' } : undefined,
      });
      res = await doFetch(signed, { signal: AbortSignal.timeout(30_000) });
    } catch {
      // Never include the URL or headers: they carry the signature.
      throw new BlobStoreError(`Blob store unreachable (${method})`);
    }
    return res;
  }

  return {
    name: 'r2',
    async put(key, data) {
      const res = await send('PUT', key, data);
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) throw new BlobStoreError(`Blob store rejected PUT (${res.status})`, res.status);
    },
    async get(key) {
      const res = await send('GET', key);
      if (res.status === 404) {
        await res.arrayBuffer().catch(() => {});
        return null;
      }
      if (!res.ok) {
        await res.arrayBuffer().catch(() => {});
        throw new BlobStoreError(`Blob store rejected GET (${res.status})`, res.status);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async delete(keys) {
      // One DELETE per object: universally supported, and runs have few chunks.
      for (let i = 0; i < keys.length; i += 8) {
        await Promise.all(
          keys.slice(i, i + 8).map(async (key) => {
            const res = await send('DELETE', key);
            await res.arrayBuffer().catch(() => {});
            if (!res.ok && res.status !== 404) throw new BlobStoreError(`Blob store rejected DELETE (${res.status})`, res.status);
          }),
        );
      }
    },
  };
}
