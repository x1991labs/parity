/**
 * Run artifacts: the full ScenarioResult payloads of a run.
 *
 * Payloads are never stored in table rows. The scenarios of a run are packed
 * into chunks (~512 KB of JSON each), gzipped, encrypted with AES-256-GCM
 * (random IV per chunk, the blob key as additional authenticated data) and
 * written to the blob store under
 *
 *     parity/<org id>/<project id>/<run id>/<chunk index>
 *
 * Scenario rows keep (chunk_index, chunk_offset); reading one scenario fetches
 * and decrypts exactly one chunk. The id of the data key is stored in every
 * chunk header and on the run, so keys can be rotated.
 */
import { getBlobStore } from './adapters/blob/index.ts';
import { decryptJson, encryptText } from './crypto.ts';
import { exec, query } from './db.ts';
import { HttpError } from './errors.ts';

export const artifactPrefix = (orgId: string, projectId: string, runId: string): string =>
  `parity/${orgId}/${projectId}/${runId}`;

export const chunkKey = (prefix: string, index: number): string => `${prefix}/${index}`;

export const chunkKeys = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => chunkKey(prefix, index));

export interface PackedArtifacts {
  prefix: string;
  chunks: { key: string; bytes: Uint8Array }[];
  /** Where scenario i lives: placements[i]. */
  placements: { chunk_index: number; chunk_offset: number }[];
  keyId: string;
  totalBytes: number;
}

/**
 * Packs scenarios into encrypted chunks one at a time. CPU only; nothing is
 * written. Each scenario arrives as the JSON it will be stored as, so it is
 * serialised exactly once and the object can be dropped by the caller; at most
 * one chunk of plaintext (~`targetBytes`) is held at any moment.
 */
export class ArtifactPacker {
  private readonly chunks: PackedArtifacts['chunks'] = [];
  private readonly placements: PackedArtifacts['placements'] = [];
  private parts: string[] = [];
  private size = 0;
  private keyId = '';
  private totalBytes = 0;
  // Plain fields, no parameter properties: the Node scripts load this file with type stripping only.
  private readonly prefix: string;
  private readonly targetBytes: number;

  constructor(prefix: string, targetBytes: number) {
    this.prefix = prefix;
    this.targetBytes = targetBytes;
  }

  /** `json` must be a sanitised, size-limited scenario; `bytes` its UTF-8 length. */
  async add(json: string, bytes: number): Promise<void> {
    if (this.parts.length > 0 && this.size + bytes > this.targetBytes) await this.seal();
    this.placements.push({ chunk_index: this.chunks.length, chunk_offset: this.parts.length });
    this.parts.push(json);
    this.size += bytes;
  }

  private async seal(): Promise<void> {
    if (this.parts.length === 0) return;
    const key = chunkKey(this.prefix, this.chunks.length);
    const sealed = await encryptText(`[${this.parts.join(',')}]`, key);
    this.parts = [];
    this.size = 0;
    this.keyId = sealed.keyId;
    this.totalBytes += sealed.bytes.byteLength;
    this.chunks.push({ key, bytes: sealed.bytes });
  }

  async finish(): Promise<PackedArtifacts> {
    await this.seal();
    return { prefix: this.prefix, chunks: this.chunks, placements: this.placements, keyId: this.keyId, totalBytes: this.totalBytes };
  }
}

/** Packs already-parsed scenarios (scripts, tests). `scenarios` must already be sanitised and size-limited. */
export async function packArtifacts(prefix: string, scenarios: unknown[], targetBytes: number): Promise<PackedArtifacts> {
  const packer = new ArtifactPacker(prefix, targetBytes);
  for (const scenario of scenarios) {
    const json = JSON.stringify(scenario);
    await packer.add(json, Buffer.byteLength(json));
  }
  return packer.finish();
}

const storageUnavailable = () =>
  new HttpError(503, 'storage_unavailable', 'Artifact storage is unavailable; the report was not stored. Retry later.', {}, { 'Retry-After': '30' });

/** Best effort; anything left behind is only ciphertext without a run row. */
export async function deleteArtifacts(prefix: string, count: number): Promise<void> {
  if (count > 0) await getBlobStore().delete(chunkKeys(prefix, count));
}

/**
 * Writes every chunk. All or nothing from the caller's point of view: when a
 * write fails, the chunks already written are removed again and a 503 is
 * thrown, before any run row exists.
 */
export async function writeArtifacts(packed: PackedArtifacts): Promise<void> {
  const store = getBlobStore();
  let written = 0;
  try {
    for (let i = 0; i < packed.chunks.length; i += 4) {
      const batch = packed.chunks.slice(i, i + 4);
      written += batch.length; // counted up front so a partial batch is cleaned up too
      await Promise.all(batch.map((chunk) => store.put(chunk.key, chunk.bytes)));
    }
  } catch (err) {
    console.error('[parity] artifact write failed:', err instanceof Error ? err.message : 'unknown');
    try {
      await deleteArtifacts(packed.prefix, written);
    } catch {
      await enqueueBlobPurge(packed.prefix, written).catch(() => {});
    }
    throw storageUnavailable();
  }
}

/** Fetches and decrypts one chunk, returns one scenario of it. */
export async function readScenarioPayload<T>(prefix: string, chunkIndex: number, chunkOffset: number): Promise<T> {
  const key = chunkKey(prefix, chunkIndex);
  let bytes: Uint8Array | null;
  try {
    bytes = await getBlobStore().get(key);
  } catch (err) {
    console.error('[parity] artifact read failed:', err instanceof Error ? err.message : 'unknown');
    throw storageUnavailable();
  }
  if (!bytes) throw new HttpError(404, 'artifact_missing', 'The stored payload of this scenario is no longer available');
  const group = await decryptJson<T[]>(bytes, key);
  const scenario = group[chunkOffset];
  if (scenario === undefined) throw new HttpError(404, 'artifact_missing', 'The stored payload of this scenario is no longer available');
  return scenario;
}

// ---- deferred deletion ------------------------------------------------------

/** Joins the caller's transaction: the blobs go if and only if the delete commits. */
export async function enqueueBlobPurge(prefix: string, chunkCount: number): Promise<void> {
  if (chunkCount <= 0) return;
  await exec('INSERT INTO parity.blob_purge_queue (prefix, chunk_count, created_at) VALUES ($1, $2, $3)', [prefix, chunkCount, Date.now()]);
}

/** Queues the artifacts of every run matching `where` (a condition on alias `r`, with `params`). */
export async function enqueueRunsBlobPurge(where: string, params: (string | number)[]): Promise<void> {
  await exec(
    `INSERT INTO parity.blob_purge_queue (prefix, chunk_count, created_at)
     SELECT r.artifact_prefix, r.chunk_count, (extract(epoch from now()) * 1000)::bigint
       FROM parity.runs r WHERE r.chunk_count > 0 AND ${where}`,
    params,
  );
}

/** Deletes queued artifacts from the blob store. Safe to run concurrently (deletes are idempotent). */
export async function drainBlobPurgeQueue(limit = 200): Promise<number> {
  const rows = await query<{ seq: number; prefix: string; chunk_count: number }>(
    'SELECT seq, prefix, chunk_count FROM parity.blob_purge_queue ORDER BY seq LIMIT $1',
    [limit],
  );
  let done = 0;
  for (const row of rows) {
    try {
      await deleteArtifacts(row.prefix, row.chunk_count);
    } catch (err) {
      console.error('[parity] artifact delete failed; will retry:', err instanceof Error ? err.message : 'unknown');
      continue;
    }
    await exec('DELETE FROM parity.blob_purge_queue WHERE seq = $1', [row.seq]);
    done++;
  }
  return done;
}
